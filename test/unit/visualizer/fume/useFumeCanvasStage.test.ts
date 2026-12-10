// @vitest-environment jsdom
import { act, createElement, useRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { MotionValue } from 'framer-motion';
import type { Theme } from '../../../../src/types';
import type { FumeBackgroundScene } from '../../../../src/components/visualizer/fume/FumeBackground';
import { createFumeCameraState } from '../../../../src/components/visualizer/fume/fumeCameraStep';
import type { FumeStageDriver, FumeStageScene } from '../../../../src/components/visualizer/fume/fumeStage';
import { useFumeCanvasStage } from '../../../../src/components/visualizer/fume/useFumeCanvasStage';

// test/unit/visualizer/fume/useFumeCanvasStage.test.ts
// fume 舞台暂停时的零排帧：paused = true 只同步画第一帧，一帧也不排；播放中才排帧，切到暂停时卸掉排着的那帧。

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const background = vi.hoisted(() => ({ draw: vi.fn() }));
vi.mock('../../../../src/components/visualizer/fume/FumeBackground', () => ({ drawFumeBackground: background.draw }));

type Probe = { scene: FumeStageScene; driver: FumeStageDriver; paused: boolean };

/** 舞台画布由探针自己建，其余原样交给 hook。 */
const Harness = ({ scene, driver, paused }: Probe) => {
    const canvasRef = useRef<HTMLCanvasElement | null>(null);
    useFumeCanvasStage(canvasRef, scene, driver, paused);
    return createElement('canvas', { ref: canvasRef });
};

/** 站着不动的 MotionValue：舞台每帧只 get() 它。 */
const motionValue = (): MotionValue<number> => ({ get: () => 0 }) as MotionValue<number>;

/** 2D 上下文什么都不画：这里只关心排了几帧。 */
const createFake2d = () => ({
    setTransform() {},
    clearRect() {},
    save() {},
    restore() {},
    translate() {},
}) as unknown as CanvasRenderingContext2D;

const createScene = (): FumeStageScene => ({
    article: null,
    lines: [],
    theme: { name: 'probe', primaryColor: '#ffffff' } as Theme,
    viewport: { width: 320, height: 240 },
    backgroundScene: {} as unknown as FumeBackgroundScene,
    overviewCamera: null,
    overviewStartTime: 0,
    passedFadeDuration: 1,
    cameraSpeed: 1,
    cameraTrackingMode: 'stepped',
    glowIntensity: 1,
    backgroundObjectOpacity: 1,
    showPrintStamp: false,
    textHoldRatio: 1,
    showText: true,
    staticMode: false,
});

const createDriver = (): FumeStageDriver => ({
    currentTime: motionValue(),
    audioPower: motionValue(),
    audioBands: {
        bass: motionValue(),
        lowMid: motionValue(),
        mid: motionValue(),
        vocal: motionValue(),
        treble: motionValue(),
    },
    cameraState: createFumeCameraState(),
    getLineIndex: () => 0,
    onPrintedContent: () => undefined,
});

let root: Root;
let host: HTMLDivElement;
let frames: Map<number, FrameRequestCallback>;
let raf: Mock<(callback: FrameRequestCallback) => number>;
let caf: Mock<(handle: number) => void>;
let scene: FumeStageScene;
let driver: FumeStageDriver;

const mount = (paused: boolean) => act(() => {
    root.render(createElement(Harness, { scene, driver, paused }));
});
/** 像浏览器的一帧那样把排着的回调跑掉；跑过的帧不再留在队列里。 */
const tick = (nowMs: number) => {
    const callbacks = [...frames.values()];
    frames.clear();
    for (const callback of callbacks) callback(nowMs);
};

beforeEach(() => {
    frames = new Map();
    let handle = 0;
    raf = vi.fn<(callback: FrameRequestCallback) => number>((callback) => {
        handle += 1;
        frames.set(handle, callback);
        return handle;
    });
    caf = vi.fn<(handle: number) => void>((id) => {
        frames.delete(id);
    });
    vi.stubGlobal('requestAnimationFrame', raf);
    vi.stubGlobal('cancelAnimationFrame', caf);
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(createFake2d() as never);
    background.draw.mockReset();
    scene = createScene();
    driver = createDriver();
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
});

afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

describe('useFumeCanvasStage 的排帧', () => {
    it('paused = true：只同步画第一帧，一帧也不排；场景变了重画也不排', () => {
        mount(true);
        expect(background.draw).toHaveBeenCalledTimes(1);
        expect(raf).not.toHaveBeenCalled();

        scene = { ...scene, viewport: { width: 640, height: 480 } };
        mount(true);
        expect(background.draw).toHaveBeenCalledTimes(2);
        expect(raf).not.toHaveBeenCalled();
        expect(frames.size).toBe(0);
    });

    it('播放中首帧之后排且只排一帧、一帧接一帧；切到暂停就卸掉排着的帧，之后不再排', () => {
        mount(false);
        expect(background.draw).toHaveBeenCalledTimes(1);
        expect(frames.size).toBe(1);

        tick(16);
        expect(background.draw).toHaveBeenCalledTimes(2);
        expect(frames.size).toBe(1);

        mount(true);
        expect(caf).toHaveBeenCalledTimes(1);
        expect(frames.size).toBe(0);
        expect(background.draw).toHaveBeenCalledTimes(3);

        tick(32);
        expect(background.draw).toHaveBeenCalledTimes(3);
        expect(raf).toHaveBeenCalledTimes(2);
    });
});
