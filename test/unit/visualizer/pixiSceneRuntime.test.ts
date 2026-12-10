// @vitest-environment jsdom
import { motionValue, type MotionValue } from 'framer-motion';
import type { Application, Container } from 'pixi.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LyricRenderScale, Theme } from '@/types';
import { createPixiStageApp, PixiSceneRuntime, type PixiSceneSong, type PixiStageOptions } from '@/components/visualizer/pixi/pixiSceneRuntime';
import type { loadPixi } from '@/components/visualizer/pixi/loadPixi';

// test/unit/visualizer/pixiSceneRuntime.test.ts
// 段落场景运行时的公共骨架：Pixi 应用怎么建、第一帧分几步装上、暂停守卫、跟随宿主尺寸与防抖重建、换歌的两帧交接，
// 以及 destroy 的清理顺序与幂等。用一个最小的探针子类接上真的场景缓存与交接状态机，Pixi 应用换成按先后记事的替身。
// 样式接进来要用的钩子也在这里钉：第一帧之前先读样式自己的东西、交接备场景的钩子与片尾卡的交接、尺寸变了之后场景怎么跟上。

type PixiModule = Awaited<ReturnType<typeof loadPixi>>;

const stubs = vi.hoisted(() => ({
    loadPixi: vi.fn<() => Promise<unknown>>(),
    makeContext: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
    link: vi.fn<(...args: unknown[]) => Promise<void>>(),
}));
vi.mock('@/components/visualizer/pixi/loadPixi', () => ({ loadPixi: stubs.loadPixi }));
vi.mock('@/components/visualizer/pixi/pixiWebGLContext', () => ({ makePixiContext: stubs.makeContext }));
vi.mock('@/components/visualizer/pixi/pixiProgramLinks', () => ({ linkPixiPrograms: stubs.link }));

// 屏幕倍率定成 2：渲染倍率 = 它 × 用户选的分辨率倍数。
Object.defineProperty(window, 'devicePixelRatio', { value: 2, configurable: true });

const required = <T>(value: T | null | undefined): T => {
    if (value === null || value === undefined) throw new Error('缺了应有的值');
    return value;
};

/** 运行时与替身应用做过的事，按先后记。 */
const trace: string[] = [];
/** 片尾卡作废时递进来的备好条目：直接替换是 null / 没带参数，两帧交接带备好的那一个。 */
const handed: (ProbeEntry | null | undefined)[] = [];
const note = (entry: string) => {
    trace.push(entry);
};

const observers: FakeObserver[] = [];
/** 基类建的尺寸观察者：用例量完新尺寸后自己触发回调。 */
class FakeObserver {
    readonly observe = vi.fn<(target: Element) => void>();
    readonly disconnect = vi.fn(() => {
        note('observer.disconnect');
    });
    constructor(readonly callback: () => void) {
        observers.push(this);
    }
}

/** Pixi 应用的替身：只记谁在什么时候被调用了什么。 */
const makeApp = () => {
    const canvas = document.createElement('canvas');
    const renderer = {
        type: 1,
        resize: vi.fn<(width: number, height: number, resolution: number) => void>(),
        render: vi.fn(() => {
            note('render');
        }),
    };
    const ticker = {
        add: vi.fn(() => {
            note('ticker.add');
        }),
        remove: vi.fn(() => {
            note('ticker.remove');
        }),
    };
    const stop = vi.fn(() => {
        note('app.stop');
    });
    const start = vi.fn(() => {
        note('app.start');
    });
    const destroy = vi.fn(() => {
        note('app.destroy');
    });
    const app = { canvas, renderer, ticker, stop, start, destroy, stage: { name: 'stage' } } as unknown as Application;
    return { app, canvas, renderer, ticker, stop, start, destroy };
};

/** 场景 holder 的替身：骨架只当它是 Pixi 的 Container，这里只有可见性和挂在谁下面。 */
class FakeHolder {
    visible = true;
    parent: FakeSceneLayer | null = null;
}
/** 场景层的替身：只管挂上、摘下。 */
class FakeSceneLayer {
    addChild(child: FakeHolder) {
        child.parent = this;
    }
    removeChild(child: FakeHolder) {
        child.parent = null;
    }
}
interface ProbeEntry {
    index: number;
    holder: Container;
    /** holder 的真身（holder 那一项只是为了对上骨架的类型）。 */
    fake: FakeHolder;
    released: boolean;
}
type ProbeSong = PixiSceneSong<{ paragraphs: { startTime: number }[] }>;
interface ProbeOptions extends PixiStageOptions {
    tuning: unknown;
    currentTime: MotionValue<number>;
    staticMode: boolean;
    showText: boolean;
    song: ProbeSong;
}

const themeA = { name: 'a' } as unknown as Theme;
const themeB = { name: 'b' } as unknown as Theme;
const songA: ProbeSong = { seed: 'a', theme: themeA, program: { paragraphs: [{ startTime: 0 }, { startTime: 10 }, { startTime: 20 }] } };
/** 段落起点和歌 A 错开：交接时新歌从它自己的那一段建起。 */
const songB: ProbeSong = { seed: 'b', theme: themeB, program: { paragraphs: [{ startTime: 5 }, { startTime: 10 }] } };

/** 接上骨架的最小运行时：场景就是一个带 holder 的记录项，帧回调只推交接状态机。 */
class ProbeRuntime extends PixiSceneRuntime<ProbeOptions, ProbeEntry> {
    frames = 0;
    /** 第一帧之前要读的东西：用例换成还没完成的 promise 来控制取消与出错。 */
    assets: Promise<void> = Promise.resolve();
    protected sceneLayer = new FakeSceneLayer() as unknown as Container;
    protected credits = {
        invalidate: (staged?: ProbeEntry | null) => {
            note('credits.invalidate');
            handed.push(staged);
        },
    };

    constructor(options: ProbeOptions, app: Application) {
        super({} as PixiModule, options, app, 'Probe');
    }

    protected resolveResolution(devicePixelRatio: number, scale: LyricRenderScale) {
        return devicePixelRatio * scale;
    }
    protected override async loadAssets() {
        note('load');
        return this.assets;
    }
    /** 交接备场景的钩子：凝彩在这里连片尾卡一起备。 */
    protected override stageEntry(song: ProbeSong, index: number) {
        note(`stage:${String(song.seed)}:${index}`);
        return super.stageEntry(song, index);
    }
    protected buildEntry(song: ProbeSong, index: number): ProbeEntry {
        note(`build:${String(song.seed)}:${index}`);
        const fake = new FakeHolder();
        return { index, holder: fake as unknown as Container, fake, released: false };
    }
    protected destroyEntry(entry: ProbeEntry) {
        note(`destroy:${entry.index}`);
        entry.released = true;
    }
    protected findParagraphIndex(song: ProbeSong, time: number) {
        for (let index = song.program.paragraphs.length - 1; index >= 0; index -= 1) {
            if (time >= (song.program.paragraphs.at(index)?.startTime ?? 0)) return index;
        }
        return 0;
    }
    protected onResized() {
        note('resized');
    }
    protected drawOverlay() {
        note('overlay');
    }
    protected releaseLayers() {
        note('release');
    }
    protected override afterResized() {
        note('afterResized');
        super.afterResized();
    }
    protected renderFrame = () => {
        this.frames += 1;
        this.songSwap.advance();
    };

    /** 下面几个只是把受保护的东西递给用例。 */
    start() {
        return this.ready();
    }
    tick() {
        return this.renderFrame;
    }
    frame() {
        this.renderFrame();
    }
    settings() {
        return this.options;
    }
    measure() {
        return this.resizeToHost(false);
    }
    requestRebuild() {
        this.scheduleRebuild();
    }
    rebuildPending() {
        return this.rebuildDue;
    }
    /** 样式自己的 renderFrame 开头看到 rebuildDue 就清场景并把它放低；探针的帧回调不画，由用例放低。 */
    acknowledgeRebuild() {
        this.rebuildDue = false;
    }
    warm(index: number) {
        return this.sceneCache.ensure(index);
    }
    cachedScenes() {
        return this.sceneCache.size;
    }
    hasRetiredScenes() {
        return this.sceneCache.hasRetired;
    }
    drainOneRetired() {
        return this.sceneCache.drainRetired();
    }
    staged() {
        return this.songSwap.staged;
    }
}

/** 场景在 onResized 里已经清掉的样式（凝彩、商籁）：尺寸变了之后什么都不排。 */
class ImmediateProbeRuntime extends ProbeRuntime {
    protected override afterResized() { }
}

/** 量得出尺寸的宿主：jsdom 的 clientWidth / clientHeight 永远是 0，这里直接写死。 */
const sizedHost = (width: number, height: number) => {
    const host = document.body.appendChild(document.createElement('div'));
    resizeHost(host, width, height);
    return host;
};
const resizeHost = (host: HTMLDivElement, width: number, height: number) => {
    Object.defineProperty(host, 'clientWidth', { value: width, configurable: true });
    Object.defineProperty(host, 'clientHeight', { value: height, configurable: true });
};

const runtimes: ProbeRuntime[] = [];
const makeRuntime = (overrides: Partial<ProbeOptions> = {}, RuntimeClass: typeof ProbeRuntime = ProbeRuntime) => {
    const fake = makeApp();
    const options: ProbeOptions = {
        host: sizedHost(800, 450),
        paused: false,
        renderScale: 1,
        antialias: false,
        tuning: {},
        staticMode: false,
        showText: true,
        song: songA,
        currentTime: motionValue(0),
        ...overrides,
    };
    const runtime = new RuntimeClass(options, fake.app);
    runtimes.push(runtime);
    return { runtime, fake, options };
};

beforeEach(() => {
    trace.length = 0;
    handed.length = 0;
    observers.length = 0;
    vi.clearAllMocks();
    vi.stubGlobal('ResizeObserver', FakeObserver);
    stubs.link.mockImplementation(async () => {
        note('link');
    });
});

afterEach(() => {
    runtimes.splice(0).forEach((runtime) => runtime.destroy());
    document.body.replaceChildren();
    vi.unstubAllGlobals();
    vi.useRealTimers();
});

describe('createPixiStageApp', () => {
    const makeModule = (rendererType: number, initImpl: () => Promise<void> = async () => undefined) => {
        const webgl = 1;
        const init = vi.fn(initImpl);
        const destroy = vi.fn();
        return {
            init,
            destroy,
            module: {
                RendererType: { WEBGL: webgl },
                Application: class {
                    renderer = { type: rendererType };
                    init = init;
                    destroy = destroy;
                },
            },
        };
    };

    it('上下文先按透明画布、MSAA、高性能建好再交给 Pixi；尺寸有下限，倍率交给样式的算法，ticker 不自启', async () => {
        const { module, init } = makeModule(1);
        stubs.loadPixi.mockResolvedValue(module);
        stubs.makeContext.mockResolvedValue({ canvas: 'made-canvas', context: 'made-context' });
        const signal = new AbortController().signal;
        const resolve = vi.fn((devicePixelRatio: number, scale: LyricRenderScale) => devicePixelRatio * scale);

        await createPixiStageApp('Probe', { host: document.createElement('div'), paused: true, renderScale: 1.5, antialias: true, signal }, resolve);

        expect(stubs.makeContext).toHaveBeenCalledWith(module, { backgroundAlpha: 0, antialias: true, powerPreference: 'high-performance' }, signal);
        // 视口（有下限的画布尺寸）一并交给样式的算法：凝彩、商籁要按它吸附纹理池的档位。
        expect(resolve).toHaveBeenCalledWith(2, 1.5, { width: 320, height: 240 });
        expect(init).toHaveBeenCalledWith({
            width: 320,
            height: 240,
            backgroundAlpha: 0,
            antialias: true,
            powerPreference: 'high-performance',
            canvas: 'made-canvas',
            context: 'made-context',
            autoDensity: true,
            resolution: 3,
            autoStart: false,
            sharedTicker: false,
            preference: 'webgl',
        });
    });

    it('样式要在建上下文时才定得下的选项（凝彩的后缓冲）：交给建上下文的和交给 Pixi init 的是同一份', async () => {
        const { module, init } = makeModule(1);
        stubs.loadPixi.mockResolvedValue(module);
        stubs.makeContext.mockResolvedValue({ canvas: 'made-canvas', context: 'made-context' });

        await createPixiStageApp(
            'Probe',
            { host: document.createElement('div'), paused: false, renderScale: 1, antialias: false },
            () => 1,
            { useBackBuffer: true },
        );

        const contextOptions = { backgroundAlpha: 0, antialias: false, powerPreference: 'high-performance', useBackBuffer: true };
        expect(stubs.makeContext).toHaveBeenCalledWith(module, contextOptions, undefined);
        expect(init).toHaveBeenCalledWith(expect.objectContaining({ ...contextOptions, canvas: 'made-canvas', context: 'made-context' }));
    });

    it('渲染器不是 WebGL：放掉画布并抛错', async () => {
        const { module, destroy } = makeModule(99);
        stubs.loadPixi.mockResolvedValue(module);
        stubs.makeContext.mockResolvedValue({});

        await expect(
            createPixiStageApp('Probe', { host: document.createElement('div'), paused: false, renderScale: 1, antialias: false }, () => 1),
        ).rejects.toThrow('Probe requires WebGL');
        expect(destroy).toHaveBeenCalledWith({ removeView: true });
    });

    it('Pixi 接不住先建好的上下文（app.init 抛错）：显式丢掉这份 WebGL 上下文，再把错原样抛出去', async () => {
        const { module } = makeModule(1, async () => {
            throw new Error('init failed');
        });
        stubs.loadPixi.mockResolvedValue(module);
        const loseContext = vi.fn();
        const getExtension = vi.fn(() => ({ loseContext }));
        stubs.makeContext.mockResolvedValue({ canvas: 'made-canvas', context: { getExtension } });

        await expect(
            createPixiStageApp('Probe', { host: document.createElement('div'), paused: false, renderScale: 1, antialias: false }, () => 1),
        ).rejects.toThrow('init failed');

        expect(getExtension).toHaveBeenCalledWith('WEBGL_lose_context');
        expect(loseContext).toHaveBeenCalledTimes(1);
    });

    it('上下文是 Pixi 自己建的（这里没交出上下文）而 app.init 抛错：没有要丢的，只把错抛出去', async () => {
        const { module } = makeModule(1, async () => {
            throw new Error('init failed');
        });
        stubs.loadPixi.mockResolvedValue(module);
        stubs.makeContext.mockResolvedValue({});

        await expect(
            createPixiStageApp('Probe', { host: document.createElement('div'), paused: false, renderScale: 1, antialias: false }, () => 1),
        ).rejects.toThrow('init failed');
    });
});

describe('PixiSceneRuntime 的第一帧', () => {
    it('量尺寸、画第一帧、链接着色器程序，之后画布才放上页面、ticker 挂上帧回调、观察宿主尺寸、画出来；没暂停就启动 ticker', async () => {
        const host = sizedHost(800, 450);
        const { runtime, fake } = makeRuntime({ host });

        await runtime.start();

        // 先读完样式自己的东西（凝彩的图片纹理），再量尺寸、画第一帧、链接着色器程序。
        expect(trace).toEqual(['load', 'resized', 'link', 'ticker.add', 'render', 'app.start']);
        expect(host.contains(fake.canvas)).toBe(true);
        expect(fake.canvas.style.width).toBe('100%');
        expect(fake.canvas.style.height).toBe('100%');
        expect(fake.canvas.style.display).toBe('block');
        expect(fake.renderer.resize).toHaveBeenCalledWith(800, 450, 2);
        expect(fake.ticker.add).toHaveBeenCalledWith(runtime.tick());
        expect(required(observers.at(0)).observe).toHaveBeenCalledWith(host);
        expect(stubs.link.mock.calls.at(0)?.[3]).toBe('Probe');
        expect(runtime.frames).toBe(1);
    });

    it('暂停着装上：第一帧照画，ticker 不启动', async () => {
        const { runtime, fake } = makeRuntime({ paused: true });

        await runtime.start();

        expect(trace).toEqual(['load', 'resized', 'link', 'ticker.add', 'render']);
        expect(fake.start).not.toHaveBeenCalled();
    });

    it('画布还没放上页面时不补画', async () => {
        const { runtime, fake } = makeRuntime();

        runtime.renderOnce();
        expect(fake.renderer.render).not.toHaveBeenCalled();
        expect(runtime.frames).toBe(0);
    });

    it('还没开始就被取消：不装，销毁之后以 AbortError 拒绝', async () => {
        const { runtime, fake } = makeRuntime({ signal: AbortSignal.abort() });

        await expect(runtime.start()).rejects.toMatchObject({ name: 'AbortError', message: 'Probe runtime creation was cancelled' });

        expect(stubs.link).not.toHaveBeenCalled();
        expect(fake.canvas.isConnected).toBe(false);
        expect(trace).toEqual(['app.stop', 'ticker.remove', 'release', 'app.destroy']);
    });

    it('装到一半被取消：着色器还没链接就停手，画布不放上页面，一样销毁', async () => {
        const controller = new AbortController();
        const { runtime, fake } = makeRuntime({ signal: controller.signal });
        const pending = runtime.start();
        controller.abort();

        await expect(pending).rejects.toMatchObject({ name: 'AbortError' });

        expect(stubs.link).not.toHaveBeenCalled();
        expect(fake.canvas.isConnected).toBe(false);
        expect(fake.destroy).toHaveBeenCalledWith({ removeView: true }, { children: true });
    });

    it('链接着色器时被取消：画布不再放上页面', async () => {
        const releases: (() => void)[] = [];
        stubs.link.mockImplementation(async () => {
            await new Promise<void>((resolve) => {
                releases.push(resolve);
            });
        });
        const controller = new AbortController();
        const { runtime, fake } = makeRuntime({ signal: controller.signal });
        const pending = runtime.start();
        await vi.waitFor(() => expect(stubs.link).toHaveBeenCalledTimes(1));
        controller.abort();
        required(releases.at(0))();

        await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
        expect(fake.canvas.isConnected).toBe(false);
        expect(fake.ticker.add).not.toHaveBeenCalled();
    });

    it('等第一拍的时候运行时已经被销毁（没有经信号）：不再往下装，以 AbortError 拒绝', async () => {
        const { runtime, fake } = makeRuntime();
        const pending = runtime.start();

        runtime.destroy();
        await expect(pending).rejects.toMatchObject({ name: 'AbortError' });

        expect(runtime.frames).toBe(0);
        expect(stubs.link).not.toHaveBeenCalled();
        expect(fake.canvas.isConnected).toBe(false);
        expect(observers).toHaveLength(0);
    });

    it('第一帧那几步自己出了错：运行时照样收干净，画布不放上页面，再把错抛出去', async () => {
        const { runtime, fake } = makeRuntime();
        stubs.link.mockRejectedValue(new Error('link failed'));

        await expect(runtime.start()).rejects.toThrow('link failed');

        expect(fake.canvas.isConnected).toBe(false);
        expect(fake.ticker.add).not.toHaveBeenCalled();
        expect(observers).toHaveLength(0);
        expect(trace).toEqual(['load', 'resized', 'app.stop', 'ticker.remove', 'release', 'app.destroy']);
    });

    it('读样式自己的东西时被取消：还没量尺寸就停手，以 AbortError 拒绝，销毁之后什么都没装', async () => {
        const controller = new AbortController();
        const { runtime, fake } = makeRuntime({ signal: controller.signal });
        let finishLoading: () => void = () => { };
        runtime.assets = new Promise<void>((resolve) => {
            finishLoading = resolve;
        });
        const pending = runtime.start();
        await Promise.resolve();
        controller.abort();
        finishLoading();

        await expect(pending).rejects.toMatchObject({ name: 'AbortError', message: 'Probe runtime creation was cancelled' });

        expect(trace).toEqual(['load', 'app.stop', 'ticker.remove', 'release', 'app.destroy']);
        expect(fake.renderer.resize).not.toHaveBeenCalled();
        expect(stubs.link).not.toHaveBeenCalled();
        expect(fake.canvas.isConnected).toBe(false);
    });

    it('读样式自己的东西出了错：原样重抛，运行时收干净，什么都没装', async () => {
        const { runtime, fake } = makeRuntime();
        runtime.assets = Promise.reject(new Error('image decode failed'));

        await expect(runtime.start()).rejects.toThrow('image decode failed');

        expect(trace).toEqual(['load', 'app.stop', 'ticker.remove', 'release', 'app.destroy']);
        expect(fake.renderer.resize).not.toHaveBeenCalled();
        expect(stubs.link).not.toHaveBeenCalled();
        expect(fake.canvas.isConnected).toBe(false);
        expect(observers).toHaveLength(0);
    });
});

describe('PixiSceneRuntime 的暂停、尺寸与倍率', () => {
    it('暂停时停 ticker 并补画一帧，继续时只启动 ticker；静态模式变了只在暂停时补画', async () => {
        const { runtime, fake, options } = makeRuntime();
        await runtime.start();
        trace.length = 0;

        runtime.setPaused(true);
        expect(trace).toEqual(['app.stop', 'render']);
        expect(options.paused).toBe(true);
        // 装上时一帧 + 暂停补的一帧。
        expect(runtime.frames).toBe(2);

        // 没有同值判断：再说一次暂停就再停一次、再补一帧（外壳只在值变了的时候才说）。
        runtime.setPaused(true);
        expect(fake.stop).toHaveBeenCalledTimes(2);
        expect(runtime.frames).toBe(3);
        runtime.setStaticMode(true);
        expect(runtime.frames).toBe(4);
        expect(options.staticMode).toBe(true);
        runtime.setStaticMode(true);
        expect(runtime.frames).toBe(4);
        runtime.setStaticMode(false);
        expect(runtime.frames).toBe(5);

        // 继续：只启动 ticker，不补画。
        runtime.setPaused(false);
        expect(fake.start).toHaveBeenCalledTimes(2);
        expect(runtime.frames).toBe(5);
        runtime.setStaticMode(true);
        expect(runtime.frames).toBe(5);
        runtime.setPaused(false);
        expect(fake.start).toHaveBeenCalledTimes(3);
    });

    it('宿主尺寸变了：渲染器立刻跟上，场景防抖重建，220ms 内的连续变化只算一次；尺寸没变不动', async () => {
        const host = sizedHost(800, 450);
        const { runtime, fake } = makeRuntime({ host, paused: true });
        await runtime.start();
        // 装上时记一次重建：第一帧把缓存场景清掉。
        expect(runtime.rebuildPending()).toBe(true);
        runtime.acknowledgeRebuild();
        vi.useFakeTimers();
        const observer = required(observers.at(0));

        observer.callback();
        expect(fake.renderer.resize).toHaveBeenCalledTimes(1);

        resizeHost(host, 1000, 500);
        observer.callback();
        expect(fake.renderer.resize).toHaveBeenLastCalledWith(1000, 500, 2);
        expect(trace.filter((entry) => entry === 'resized')).toHaveLength(2);
        vi.advanceTimersByTime(219);
        expect(runtime.rebuildPending()).toBe(false);

        resizeHost(host, 1200, 600);
        observer.callback();
        vi.advanceTimersByTime(219);
        expect(runtime.rebuildPending()).toBe(false);
        vi.advanceTimersByTime(1);
        expect(runtime.rebuildPending()).toBe(true);
        // 暂停中宿主每量出一次新尺寸都补画一帧（两次），到期再补一帧。
        expect(fake.renderer.render).toHaveBeenCalledTimes(4);
        expect(runtime.frames).toBe(4);
    });

    it('没暂停时尺寸变了：到期只记下重建，不补画', async () => {
        const host = sizedHost(800, 450);
        const { runtime, fake } = makeRuntime({ host });
        await runtime.start();
        runtime.acknowledgeRebuild();
        vi.useFakeTimers();

        resizeHost(host, 1000, 500);
        required(observers.at(0)).callback();
        vi.advanceTimersByTime(220);

        expect(runtime.rebuildPending()).toBe(true);
        expect(fake.renderer.render).toHaveBeenCalledTimes(1);
    });

    it('场景在 onResized 里已经清掉的样式把 afterResized 覆写成空：尺寸变了只重画，不排防抖重建', async () => {
        const host = sizedHost(800, 450);
        const { runtime, fake } = makeRuntime({ host, paused: true }, ImmediateProbeRuntime);
        await runtime.start();
        runtime.acknowledgeRebuild();
        trace.length = 0;
        vi.useFakeTimers();

        resizeHost(host, 1000, 500);
        required(observers.at(0)).callback();
        vi.advanceTimersByTime(1000);

        expect(fake.renderer.resize).toHaveBeenLastCalledWith(1000, 500, 2);
        expect(trace.filter((entry) => entry === 'afterResized')).toHaveLength(0);
        expect(runtime.rebuildPending()).toBe(false);
    });

    it('就地换分辨率倍率：渲染器立刻按新倍率跟上，场景防抖重建；没装好时只记下，装的时候按它来', async () => {
        const host = sizedHost(800, 450);
        const { runtime, fake, options } = makeRuntime({ host, paused: true });

        runtime.setRenderScale(1.5);
        expect(fake.renderer.resize).not.toHaveBeenCalled();

        await runtime.start();
        expect(fake.renderer.resize).toHaveBeenCalledWith(800, 450, 3);

        fake.renderer.resize.mockClear();
        runtime.setRenderScale(1.5);
        expect(fake.renderer.resize).not.toHaveBeenCalled();
        runtime.setRenderScale(1);
        expect(fake.renderer.resize).toHaveBeenCalledWith(800, 450, 2);
        expect(options.renderScale).toBe(1);
    });
});

describe('PixiSceneRuntime 换歌', () => {
    it('真正的换歌走两帧交接：第一帧离屏建好新歌当前段落的场景（旧歌还在画），第二帧才切过去，promise 这时才了结', async () => {
        const { runtime, options } = makeRuntime({ currentTime: motionValue(12) });
        await runtime.start();
        runtime.warm(0);
        runtime.warm(1);
        let settled = false;

        const handover = runtime.swapSong(songB).then(() => {
            settled = true;
        });
        expect(settled).toBe(false);
        runtime.frame();
        expect(settled).toBe(false);
        expect(options.song).toBe(songA);
        expect(runtime.cachedScenes()).toBe(2);
        const staged = required(runtime.staged());
        expect(staged.index).toBe(1);
        expect(staged.fake.visible).toBe(false);
        expect(staged.fake.parent).not.toBeNull();

        // 备场景走的是 stageEntry 钩子（凝彩在这里连片尾卡一起备）；旧歌还在画，片尾卡还没动。
        expect(trace).toContain('stage:b:1');
        expect(handed).toEqual([]);

        runtime.frame();
        await handover;

        expect(settled).toBe(true);
        expect(options.song).toBe(songB);
        expect(runtime.cachedScenes()).toBe(1);
        expect(runtime.warm(1)).toBe(staged);
        // 收进缓存的时候亮出来；递给片尾卡的就是这一个（已经亮了、已经在缓存里）。
        expect(staged.fake.visible).toBe(true);
        expect(handed).toEqual([staged]);
        expect(trace.slice(-2)).toEqual(['credits.invalidate', 'overlay']);
        // 旧歌的场景换下了：之后一帧销毁一个。
        expect(runtime.hasRetiredScenes()).toBe(true);
        expect(runtime.drainOneRetired()).toBe(true);
        expect(runtime.drainOneRetired()).toBe(true);
        expect(runtime.drainOneRetired()).toBe(false);
        expect(runtime.hasRetiredScenes()).toBe(false);
    });

    it('同一个 seed（主题改了、歌词晚到）：直接替换，清掉旧场景，片尾卡作废', async () => {
        const { runtime, options } = makeRuntime();
        await runtime.start();
        runtime.warm(0);
        trace.length = 0;
        const retuned: ProbeSong = { ...songA, theme: themeB, program: { paragraphs: [] } };

        await runtime.swapSong(retuned);

        expect(trace).toEqual(['destroy:0', 'credits.invalidate', 'overlay']);
        // 没有备好的：片尾卡手里那张直接作废，自己重画。
        expect(handed).toHaveLength(1);
        expect(handed.at(0)).toBeNull();
        expect(options.song).toBe(retuned);
        expect(runtime.cachedScenes()).toBe(0);
    });

    it('换歌主题没变（同一个主题下换了歌）：片尾卡照旧作废，画框不重画', async () => {
        const { runtime, options } = makeRuntime();
        await runtime.start();
        runtime.warm(0);
        trace.length = 0;
        const sameTheme: ProbeSong = { ...songB, theme: themeA };

        const handover = runtime.swapSong(sameTheme);
        runtime.frame();
        runtime.frame();
        await handover;

        expect(options.song).toBe(sameTheme);
        expect(trace.filter((entry) => entry === 'credits.invalidate')).toHaveLength(1);
        expect(trace).not.toContain('overlay');
    });

    it('暂停中换歌：ticker 停着、没有帧来推进交接，所以直接替换并补画一帧', async () => {
        const { runtime, fake, options } = makeRuntime({ paused: true });
        await runtime.start();
        runtime.warm(0);
        fake.renderer.render.mockClear();

        await runtime.swapSong(songB);

        expect(options.song).toBe(songB);
        expect(runtime.cachedScenes()).toBe(0);
        expect(runtime.staged()).toBeNull();
        expect(fake.renderer.render).toHaveBeenCalledTimes(1);
    });

    it('还没有画面（第一帧前）：只记下新歌，不走交接', async () => {
        const { runtime, options } = makeRuntime();
        runtime.warm(0);
        trace.length = 0;

        await runtime.swapSong(songB);

        expect(options.song).toBe(songB);
        expect(trace).toEqual(['destroy:0', 'credits.invalidate', 'overlay']);
    });

    it('交接还没开始画就被取消：立刻了结，按直接替换处理', async () => {
        const controller = new AbortController();
        const { runtime, options } = makeRuntime();
        await runtime.start();
        runtime.warm(0);
        trace.length = 0;

        const handover = runtime.swapSong(songB, controller.signal);
        controller.abort();
        await handover;

        expect(options.song).toBe(songB);
        expect(runtime.cachedScenes()).toBe(0);
        expect(trace).toEqual(['destroy:0', 'credits.invalidate', 'overlay']);
    });
});

describe('PixiSceneRuntime 销毁', () => {
    it('按顺序收尾：先了结等交接的人，再停 ticker、摘掉尺寸观察、放掉缓存场景与图层，最后销毁应用', async () => {
        const { runtime, fake, options } = makeRuntime();
        await runtime.start();
        runtime.warm(0);
        runtime.warm(1);
        const handover = runtime.swapSong(songB);
        runtime.frame();
        vi.useFakeTimers();
        runtime.requestRebuild();
        trace.length = 0;

        runtime.destroy();
        await handover;
        vi.advanceTimersByTime(1000);

        expect(trace).toEqual([
            'destroy:0',
            'observer.disconnect',
            'app.stop',
            'ticker.remove',
            'destroy:0',
            'destroy:1',
            'release',
            'app.destroy',
        ]);
        expect(fake.ticker.remove).toHaveBeenCalledWith(runtime.tick());
        expect(fake.destroy).toHaveBeenCalledWith({ removeView: true }, { children: true });
        expect(options.song).toBe(songA);
    });

    it('幂等：销毁之后各入口都不再做事', async () => {
        const { runtime, fake, options } = makeRuntime();
        await runtime.start();
        runtime.destroy();
        trace.length = 0;
        const frames = runtime.frames;

        runtime.destroy();
        runtime.setPaused(true);
        runtime.setStaticMode(true);
        runtime.setRenderScale(2);
        runtime.renderOnce();
        runtime.measure();
        await runtime.swapSong(songB);

        expect(trace).toEqual([]);
        expect(runtime.frames).toBe(frames);
        expect(fake.start).toHaveBeenCalledTimes(1);
        expect(fake.stop).toHaveBeenCalledTimes(1);
        expect(options.song).toBe(songA);
        expect(options.paused).toBe(false);
    });
});
