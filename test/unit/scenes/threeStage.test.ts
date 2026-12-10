// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';

// test/unit/scenes/threeStage.test.ts
// createThreeRendererHost / createThreeStage 的接线单测：渲染器参数透传、单一 rAF 循环、contextLost 与 dispose 清理。

type FakeRendererParams = {
    alpha: boolean;
    antialias: boolean;
    depth: boolean;
    powerPreference: string;
    stencil: boolean;
};

interface FakeRenderer {
    domElement: HTMLCanvasElement;
    params: FakeRendererParams;
    setPixelRatio: ReturnType<typeof vi.fn>;
    setSize: ReturnType<typeof vi.fn>;
    getDrawingBufferSize: ReturnType<typeof vi.fn<() => { x: number; y: number }>>;
    setClearColor: ReturnType<typeof vi.fn>;
    dispose: ReturnType<typeof vi.fn>;
    forceContextLoss: ReturnType<typeof vi.fn>;
    render: ReturnType<typeof vi.fn>;
    debug: { checkShaderErrors: boolean };
    info: { autoReset: boolean };
    shadowMap: { type: number; autoUpdate: boolean; enabled: boolean };
    outputColorSpace: string;
    toneMapping: number;
    toneMappingExposure: number;
}

const madeRenderers: FakeRenderer[] = [];

vi.mock('three', () => {
    const makeRenderer = (params: FakeRendererParams): FakeRenderer => {
        let lastWidth = 0;
        let lastHeight = 0;
        const renderer: FakeRenderer = {
            domElement: document.createElement('canvas'),
            params,
            setPixelRatio: vi.fn(),
            setSize: vi.fn((width: number, height: number) => {
                lastWidth = width;
                lastHeight = height;
            }),
            getDrawingBufferSize: vi.fn(() => ({ x: lastWidth, y: lastHeight })),
            setClearColor: vi.fn(),
            dispose: vi.fn(),
            forceContextLoss: vi.fn(),
            render: vi.fn(),
            debug: { checkShaderErrors: true },
            info: { autoReset: true },
            shadowMap: { type: 0, autoUpdate: true, enabled: false },
            outputColorSpace: '',
            toneMapping: 0,
            toneMappingExposure: 1,
        };
        madeRenderers.push(renderer);
        return renderer;
    };
    return {
        WebGLRenderer: vi.fn(function (params: FakeRendererParams) { return makeRenderer(params); }),
        PerspectiveCamera: vi.fn(function () {
            return {
                aspect: 1,
                near: 0.05,
                updateProjectionMatrix: vi.fn(),
                updateMatrixWorld: vi.fn(),
                matrixWorldInverse: { copy: vi.fn() },
                projectionMatrix: {},
            };
        }),
        Color: vi.fn(function () { return {}; }),
        Vector3: vi.fn(function () { return { set: vi.fn(), applyMatrix4: vi.fn(), copy: vi.fn() }; }),
        Vector4: vi.fn(function () { return { set: vi.fn(), applyMatrix4: vi.fn() }; }),
        SRGBColorSpace: 'srgb',
        NeutralToneMapping: 7,
        PCFShadowMap: 1,
    };
});

import * as THREE from 'three';
import { createThreeRendererHost, createThreeStage } from '../../../src/components/scenes/kit/threeStage';

class FakeResizeObserver {
    static instances: FakeResizeObserver[] = [];
    callback: (entries: { contentRect: { width: number; height: number } }[]) => void;
    observed: Element | null = null;
    disconnected = false;
    constructor(callback: FakeResizeObserver['callback']) {
        this.callback = callback;
        FakeResizeObserver.instances.push(this);
    }
    observe(target: Element) {
        this.observed = target;
    }
    disconnect() {
        this.disconnected = true;
    }
    fire(width: number, height: number) {
        this.callback([{ contentRect: { width, height } }]);
    }
    fireEmpty() {
        this.callback([]);
    }
}

const lastRenderer = (): FakeRenderer => madeRenderers[madeRenderers.length - 1];

describe('createThreeRendererHost', () => {
    beforeEach(() => {
        madeRenderers.length = 0;
        FakeResizeObserver.instances.length = 0;
        vi.stubGlobal('ResizeObserver', FakeResizeObserver);
        vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1));
        vi.stubGlobal('cancelAnimationFrame', vi.fn());
    });

    it('把町景所需的渲染器参数原样透传给 three（machi 预设）', () => {
        const host = createThreeRendererHost(document.createElement('div'), {
            alpha: true,
            antialias: false,
            stencil: false,
            toneMapping: THREE.NeutralToneMapping,
            toneMappingExposure: 1.0,
            outputColorSpace: THREE.SRGBColorSpace,
            shadowMapType: THREE.PCFShadowMap,
            shadowMapAutoUpdate: false,
            infoAutoReset: false,
            checkShaderErrors: false,
            pixelRatio: 2,
        });
        const renderer = lastRenderer();
        expect(renderer.params).toEqual({ alpha: true, antialias: false, depth: true, powerPreference: 'high-performance', stencil: false });
        expect(renderer.shadowMap.type).toBe(THREE.PCFShadowMap);
        expect(renderer.shadowMap.autoUpdate).toBe(false);
        expect(renderer.info.autoReset).toBe(false);
        expect(renderer.debug.checkShaderErrors).toBe(false);
        expect(renderer.outputColorSpace).toBe(THREE.SRGBColorSpace);
        expect(renderer.toneMapping).toBe(THREE.NeutralToneMapping);
        expect(renderer.setPixelRatio).toHaveBeenCalledWith(2);
        expect(host.canvas).toBe(renderer.domElement);
        host.dispose();
    });

    it('未给选项时用 threeStage 的向后兼容默认值', () => {
        createThreeRendererHost(document.createElement('div'), { alpha: false });
        const renderer = lastRenderer();
        expect(renderer.params.antialias).toBe(true);
        expect(renderer.params.depth).toBe(true);
        expect(renderer.params.stencil).toBe(false);
        expect(renderer.params.powerPreference).toBe('high-performance');
    });

    it('隐喻预设：关深度、关抗锯齿、带 alpha，走同一个宿主', () => {
        createThreeRendererHost(document.createElement('div'), { alpha: true, antialias: false, depth: false, stencil: false });
        expect(lastRenderer().params).toEqual({ alpha: true, antialias: false, depth: false, powerPreference: 'high-performance', stencil: false });
    });

    it('单一 rAF 循环：wake 排一帧，stop 取消，onFrame 返回 true 续排、false 停住', () => {
        const raf = vi.mocked(globalThis.requestAnimationFrame);
        const caf = vi.mocked(globalThis.cancelAnimationFrame);
        const host = createThreeRendererHost(document.createElement('div'), { alpha: true });
        const onFrame = vi.fn((now: number) => now < 2);
        host.wake(onFrame);
        expect(raf).toHaveBeenCalledTimes(1);
        // stop 取消已排的那一帧。
        host.stop();
        expect(caf).toHaveBeenCalledTimes(1);
        // 重新 wake，帧内返回 true 续排下一帧。
        raf.mockClear();
        host.wake(onFrame);
        const tick = raf.mock.calls[0][0] as (now: number) => void;
        tick(1);
        expect(onFrame).toHaveBeenCalledWith(1);
        expect(raf).toHaveBeenCalledTimes(2);
        // onFrame 返回 false 时停住，不再排帧。
        tick(2);
        expect(onFrame).toHaveBeenCalledWith(2);
        expect(raf).toHaveBeenCalledTimes(2);
        host.dispose();
    });

    it('wake 幂等：空闲首次 wake 返回 true、pending 再 wake 返回 false、帧结束回到空闲后再 wake 返回 true', () => {
        const raf = vi.mocked(globalThis.requestAnimationFrame);
        const host = createThreeRendererHost(document.createElement('div'), { alpha: true });
        const onFrame = vi.fn(() => false);
        // 空闲：第一次 wake 真正重启循环。
        expect(host.wake(onFrame)).toBe(true);
        expect(raf).toHaveBeenCalledTimes(1);
        // 已排帧：再次 wake 只去重，不重启。
        expect(host.wake(onFrame)).toBe(false);
        expect(raf).toHaveBeenCalledTimes(1);
        // 帧执行完（onFrame 返回 false）回到空闲。
        const tick = raf.mock.calls[0][0] as (now: number) => void;
        tick(1);
        expect(onFrame).toHaveBeenCalledWith(1);
        // 空闲后再次 wake 返回 true，重新排帧。
        expect(host.wake(onFrame)).toBe(true);
        expect(raf).toHaveBeenCalledTimes(2);
        host.dispose();
    });

    it('contextLost：阻止默认、停掉循环、回调外面重建', () => {
        const caf = vi.mocked(globalThis.cancelAnimationFrame);
        const onContextLost = vi.fn();
        const host = createThreeRendererHost(document.createElement('div'), { alpha: true, onContextLost });
        host.wake(() => true);
        const event = new Event('webglcontextlost', { cancelable: true });
        const prevented = vi.fn();
        Object.defineProperty(event, 'preventDefault', { value: prevented });
        host.canvas.dispatchEvent(event);
        expect(prevented).toHaveBeenCalledTimes(1);
        expect(onContextLost).toHaveBeenCalledTimes(1);
        expect(caf).toHaveBeenCalled();
        host.dispose();
    });

    it('resize：观察容器并回调新尺寸、按新尺寸 setSize', () => {
        const onResize = vi.fn();
        const host = createThreeRendererHost(document.createElement('div'), { alpha: true, onResize });
        const observer = FakeResizeObserver.instances[0];
        observer.fire(320, 200);
        expect(onResize).toHaveBeenCalledWith(320, 200);
        expect(lastRenderer().setSize).toHaveBeenCalledWith(320, 200, false);
        host.dispose();
    });

    it('resize：先更新绘图缓冲再回调 onResize（依赖方读到的尺寸不滞后一拍）', () => {
        let renderer: FakeRenderer | null = null;
        const setSizeCallsAtCallback: number[] = [];
        const bufferAtCallback: { x: number; y: number }[] = [];
        const host = createThreeRendererHost(document.createElement('div'), {
            alpha: true,
            onResize: () => {
                setSizeCallsAtCallback.push(renderer!.setSize.mock.calls.length);
                bufferAtCallback.push(renderer!.getDrawingBufferSize());
            },
        });
        renderer = lastRenderer();
        const observer = FakeResizeObserver.instances[0];
        observer.fire(320, 200);
        expect(setSizeCallsAtCallback).toEqual([1]);
        expect(bufferAtCallback).toEqual([{ x: 320, y: 200 }]);
        host.dispose();
    });

    it('resize：空 entries（观察器发回的兜底）不碰 renderer、不回调', () => {
        const onResize = vi.fn();
        const host = createThreeRendererHost(document.createElement('div'), { alpha: true, onResize });
        const observer = FakeResizeObserver.instances[0];
        expect(() => observer.fireEmpty()).not.toThrow();
        expect(onResize).not.toHaveBeenCalled();
        expect(lastRenderer().setSize).not.toHaveBeenCalled();
        host.dispose();
    });

    it('dispose：停循环、断开观察、交还上下文、摘画布', () => {
        const host = createThreeRendererHost(document.createElement('div'), { alpha: true });
        const renderer = lastRenderer();
        const removeSpy = vi.spyOn(renderer.domElement, 'remove');
        host.dispose();
        expect(FakeResizeObserver.instances[0].disconnected).toBe(true);
        expect(renderer.dispose).toHaveBeenCalledTimes(1);
        expect(renderer.forceContextLoss).toHaveBeenCalledTimes(1);
        expect(removeSpy).toHaveBeenCalledTimes(1);
    });

    it('dispose 幂等：重复 dispose 不再交还上下文、不再摘画布', () => {
        const host = createThreeRendererHost(document.createElement('div'), { alpha: true });
        const renderer = lastRenderer();
        const removeSpy = vi.spyOn(renderer.domElement, 'remove');
        host.dispose();
        host.dispose();
        expect(renderer.dispose).toHaveBeenCalledTimes(1);
        expect(renderer.forceContextLoss).toHaveBeenCalledTimes(1);
        expect(removeSpy).toHaveBeenCalledTimes(1);
    });

    it('use-after-dispose 防护：dispose 后 wake 返回 false 不排帧、setSize 不碰 renderer', () => {
        const raf = vi.mocked(globalThis.requestAnimationFrame);
        const host = createThreeRendererHost(document.createElement('div'), { alpha: true });
        const renderer = lastRenderer();
        host.dispose();
        raf.mockClear();
        renderer.setSize.mockClear();
        expect(host.wake(() => true)).toBe(false);
        expect(raf).not.toHaveBeenCalled();
        host.setSize(320, 200);
        expect(renderer.setSize).not.toHaveBeenCalled();
        host.setPixelRatio(2);
        expect(renderer.setPixelRatio).not.toHaveBeenCalled();
    });

    it('use-after-dispose 防护：迟到的 ResizeObserver 与 contextLost 直接短路', () => {
        const onResize = vi.fn();
        const onContextLost = vi.fn();
        const host = createThreeRendererHost(document.createElement('div'), { alpha: true, onResize, onContextLost });
        const observer = FakeResizeObserver.instances[0];
        host.dispose();
        observer.fire(320, 200);
        expect(onResize).not.toHaveBeenCalled();
        const event = new Event('webglcontextlost', { cancelable: true });
        host.canvas.dispatchEvent(event);
        expect(onContextLost).not.toHaveBeenCalled();
    });
});

describe('createThreeStage', () => {
    beforeEach(() => {
        madeRenderers.length = 0;
        FakeResizeObserver.instances.length = 0;
        vi.stubGlobal('ResizeObserver', FakeResizeObserver);
        vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1));
        vi.stubGlobal('cancelAnimationFrame', vi.fn());
    });

    it('保持既有 scenes 调用方的默认行为（透明、开抗锯齿、按画质 DPR）', () => {
        const container = document.createElement('div');
        Object.defineProperty(container, 'clientWidth', { value: 640 });
        Object.defineProperty(container, 'clientHeight', { value: 360 });
        const ctx = {
            container,
            quality: { get: vi.fn(() => 1.5), onChange: vi.fn(() => () => {}) },
        };
        const stage = createThreeStage(ctx as never, {});
        const renderer = lastRenderer();
        expect(renderer.params.alpha).toBe(true);
        expect(renderer.params.antialias).toBe(true);
        expect(renderer.setClearColor).toHaveBeenCalledWith(0x000000, 0);
        expect(renderer.setPixelRatio).toHaveBeenCalledWith(1.5);
        expect(stage.render).toBeTypeOf('function');
        expect(stage.project).toBeTypeOf('function');
        expect(stage.dispose).toBeTypeOf('function');
        stage.dispose();
        expect(renderer.forceContextLoss).toHaveBeenCalledTimes(1);
    });
});
