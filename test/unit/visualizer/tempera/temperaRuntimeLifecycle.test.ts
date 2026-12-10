// @vitest-environment jsdom
import { motionValue } from 'framer-motion';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_TEMPERA_TUNING } from '@/types';
import type { Line, TemperaTuning, Theme } from '@/types';
import { snapResolutionToTexturePool } from '@/components/visualizer/pixi/pixiTextureBudget';
import { resolveLyricPixelRatio } from '@/utils/lyricRenderQuality';
import {
    TemperaPixiRuntime,
    type TemperaRuntimeOptions,
    type TemperaSongContext,
} from '@/components/visualizer/tempera/createTemperaPixiRuntime';
import { compileTemperaProgram, findTemperaParagraphIndexAtTime } from '@/components/visualizer/tempera/temperaProgram';

// test/unit/visualizer/tempera/temperaRuntimeLifecycle.test.ts
// 凝彩运行时接在公共骨架（pixi/pixiSceneRuntime.ts）上之后的生命周期：建上下文要后缓冲、图片纹理读完才量尺寸、
// 建上下文期间和读纹理期间被取消都整体回滚、尺寸变了就地清场景、两帧换歌连片尾卡一起备、静态模式就地改不了、销毁的顺序与幂等。
// Pixi 应用、图片纹理池、片尾卡层、画框、墨染和场景构建换成按先后记事的替身，只看运行时按什么顺序动它们。

const fake = vi.hoisted(() => {
    /** 运行时与替身做过的事，按先后记。 */
    const trace: string[] = [];
    const note = (entry: string) => {
        trace.push(entry);
    };

    /** 显示树的节点：只管挂、摘、可见性和销毁。 */
    class Node {
        visible = true;
        zIndex = 0;
        sortableChildren = false;
        alpha = 1;
        rotation = 0;
        filters: unknown[] | null = null;
        destroyed = false;
        readonly children: Node[] = [];
        readonly pivot = { set: vi.fn() };
        readonly position = { set: vi.fn() };
        readonly scale = { set: vi.fn() };
        constructor(readonly name = '') { }
        addChild(...children: Node[]) {
            this.children.push(...children);
        }
        removeChild(child: Node) {
            const at = this.children.indexOf(child);
            if (at >= 0) this.children.splice(at, 1);
        }
        removeChildren() {
            const removed = [...this.children];
            this.children.length = 0;
            return removed;
        }
        unload() {
            note(`unload:${this.name}`);
        }
        destroy() {
            this.destroyed = true;
            note(`destroy:${this.name}`);
        }
    }

    /** app.init 的闸门：缺省直接放行；用例换成还没完成的 promise，模拟建上下文那一段还没结束。 */
    let initGate: Promise<void> = Promise.resolve();

    /** Pixi 应用的替身：记 init 收到的选项，帧回调和尺寸观察都记下来给用例触发。 */
    class Application {
        readonly canvas = document.createElement('canvas');
        readonly stage = new Node('stage');
        readonly renderer = {
            type: 1,
            resolution: 1,
            resize: vi.fn((width: number, height: number, resolution: number) => {
                note(`resize:${width}x${height}@${resolution}`);
            }),
            render: vi.fn(() => {
                note('render');
            }),
        };
        readonly ticker = {
            add: vi.fn<(callback: () => void) => void>(() => {
                note('ticker.add');
            }),
            remove: vi.fn(() => {
                note('ticker.remove');
            }),
        };
        initOptions: Record<string, unknown> = {};
        readonly init = vi.fn(async (options: Record<string, unknown>) => {
            await initGate;
            this.initOptions = options;
        });
        readonly start = vi.fn(() => {
            note('app.start');
        });
        readonly stop = vi.fn(() => {
            note('app.stop');
        });
        readonly destroy = vi.fn(() => {
            note('app.destroy');
        });
    }
    const apps: Application[] = [];
    class TrackedApplication extends Application {
        constructor() {
            super();
            apps.push(this);
        }
    }

    /** 场景替身：一个容器、一个调色板，没有 shot。 */
    interface FakeScene {
        container: Node;
        palette: { accent: string; tone3: string };
        shots: never[];
        postProcessFilters: never[];
        bakedTextures: Set<never>;
        activeShotIndex: number;
    }
    const scenes: FakeScene[] = [];
    const buildScene = vi.fn((_pixi: unknown, input: { programSeed: string; staticMode: boolean }, paragraph: { id?: string }) => {
        const container = new Node(`scene:${input.programSeed}:${paragraph.id ?? '?'}`);
        const scene = { container, palette: { accent: '#ffffff', tone3: '#000000' }, shots: [], postProcessFilters: [], bakedTextures: new Set<never>(), activeShotIndex: -1 };
        scenes.push(scene);
        return scene;
    });

    /** 图片纹理池替身：load 由用例换成还没完成的 promise。 */
    let imageLoad: () => Promise<void> = async () => {
        note('images.load');
    };
    class ImageTextures {
        readonly textures = new Map();
        load = vi.fn(() => imageLoad());
        destroy() {
            note('images.destroy');
        }
    }

    /** 片尾卡层替身：只记建了哪张、装了哪张、放了哪张。 */
    class CreditsLayer {
        readonly container = new Node('credits');
        poster: { id: number } | null = null;
        private nextId = 0;
        build(input: { metadata: { title?: string | null; artist?: string | null; album?: string | null } }) {
            const { title, artist, album } = input.metadata;
            if (!title && !artist && !album) return null;
            const id = (this.nextId += 1);
            note(`credits.build:${String(title)}:${id}`);
            return { id, container: new Node(`credits-view:${id}`) };
        }
        adopt(view: { id: number } | null) {
            note(`credits.adopt:${view ? view.id : 'none'}`);
            this.poster = view;
        }
        dispose() {
            note('credits.dispose');
            this.poster = null;
        }
        destroyView(view: { id: number }) {
            note(`credits.destroyView:${view.id}`);
        }
        get hasPoster() {
            return this.poster !== null;
        }
        applyFrame() { }
    }

    /** 建出来的画框层，按先后记：用例要看运行时往哪一个上画。 */
    const overlays: Overlay[] = [];
    /** 转场帧替身每帧交出的那一份；用例改字段来模拟转场走到一半。 */
    const transitionFrame = { alpha: 1, x: 0, y: 0, scale: 1, rotation: 0, blur: 0, wipe: 0, wipeAngle: 0 };
    class Overlay {
        readonly container = new Node('overlay');
        /** 每次画擦除块的参数（行程、角度、宽、高、颜色），按先后记；不进 trace，免得搅了按顺序断言的用例。 */
        readonly wipes: [travel: number, angle: number, width: number, height: number, color: string][] = [];
        constructor() {
            overlays.push(this);
        }
        draw() {
            note('overlay.draw');
        }
        drawWipe(travel: number, angle: number, width: number, height: number, color: string) {
            this.wipes.push([travel, angle, width, height, color]);
        }
        release() {
            note('overlay.release');
        }
    }

    class InkFlash {
        readonly container = new Node('ink');
        update() { }
        destroy() {
            note('ink.destroy');
        }
    }

    const observers: { callback: () => void }[] = [];
    class ResizeObserver {
        constructor(readonly callback: () => void) {
            observers.push(this);
        }
        observe = vi.fn();
        disconnect() {
            note('observer.disconnect');
        }
    }

    return {
        trace,
        note,
        Node,
        TrackedApplication,
        apps,
        buildScene,
        scenes,
        setImageLoad: (load: () => Promise<void>) => {
            imageLoad = load;
        },
        setInitGate: (gate: Promise<void>) => {
            initGate = gate;
        },
        ImageTextures,
        CreditsLayer,
        Overlay,
        overlays,
        transitionFrame,
        InkFlash,
        ResizeObserver,
        observers,
        loadPixi: vi.fn<() => Promise<unknown>>(),
        makeContext: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
        link: vi.fn<(...args: unknown[]) => Promise<void>>(),
        gradientFills: vi.fn(),
        transitionBlur: vi.fn(),
    };
});

vi.mock('@/components/visualizer/pixi/loadPixi', () => ({ loadPixi: fake.loadPixi }));
vi.mock('@/components/visualizer/pixi/pixiWebGLContext', () => ({ makePixiContext: fake.makeContext }));
vi.mock('@/components/visualizer/pixi/pixiProgramLinks', () => ({ linkPixiPrograms: fake.link }));
vi.mock('@/components/visualizer/tempera/temperaSceneBuilder', () => ({ buildTemperaScene: fake.buildScene }));
vi.mock('@/components/visualizer/tempera/temperaSceneFilters', () => ({ setTemperaTransitionBlur: fake.transitionBlur }));
vi.mock('@/components/visualizer/tempera/temperaShapes', () => ({ destroyTemperaGradientFills: fake.gradientFills }));
vi.mock('@/components/visualizer/tempera/temperaImageTextures', () => ({ TemperaImageTextures: fake.ImageTextures }));
vi.mock('@/components/visualizer/tempera/temperaOverlay', () => ({ TemperaOverlay: fake.Overlay }));
vi.mock('@/components/visualizer/tempera/temperaInkFlash', () => ({ TemperaInkFlash: fake.InkFlash }));
vi.mock('@/components/visualizer/tempera/temperaCreditsLayer', async (importOriginal) => ({
    ...await importOriginal<Record<string, unknown>>(),
    TemperaCreditsLayer: fake.CreditsLayer,
}));
vi.mock('@/components/visualizer/tempera/temperaShotFrame', () => ({
    resolveTemperaShotExit: () => 1,
    updateTemperaShot: vi.fn(),
}));
vi.mock('@/components/visualizer/tempera/temperaSceneFrame', async (importOriginal) => ({
    ...await importOriginal<Record<string, unknown>>(),
    findTemperaActiveShotIndex: () => 0,
    resolveTemperaSceneTransitionFrame: () => fake.transitionFrame,
}));
vi.mock('@/services/beatFx/beatFxLive', () => ({
    getBeatEffectStrength: () => 0,
    getBeatFxHeard: () => ({ key: null, time: null }),
}));

const required = <T>(value: T | null | undefined): T => {
    if (value === null || value === undefined) throw new Error('缺了应有的值');
    return value;
};

const theme = { name: 'a', backgroundColor: '#000000', primaryColor: '#ffffff', accentColor: '#ff0000' } as unknown as Theme;

const lines = (prefix: string): Line[] => Array.from({ length: 5 }, (_, index) => ({
    id: `${prefix}-${index}`,
    startTime: index * 10,
    endTime: index * 10 + 8,
    fullText: `${prefix}${index}`,
    words: [],
    isChorus: false,
})) as Line[];
const songOf = (seed: string, songTheme: Theme = theme): TemperaSongContext => ({
    seed,
    theme: songTheme,
    coverColors: [],
    program: compileTemperaProgram(lines(seed), seed, { wholeLineLyrics: false }),
});
const songA = songOf('a');
const songB = songOf('b');

/** 这一档 tuning、这个视口下吸附到纹理池档位的渲染倍率。 */
const snapped = (tuning: TemperaTuning, width = 800, height = 450) =>
    snapResolutionToTexturePool(width, height, resolveLyricPixelRatio(tuning.textureResolution, 1));

/** 量得出尺寸的宿主：jsdom 的 clientWidth / clientHeight 永远是 0，这里直接写死。 */
const sizedHost = (width: number, height: number) => {
    const host = document.body.appendChild(document.createElement('div'));
    Object.defineProperty(host, 'clientWidth', { value: width, configurable: true });
    Object.defineProperty(host, 'clientHeight', { value: height, configurable: true });
    return host;
};

type Mounted = { runtime: TemperaPixiRuntime; app: InstanceType<typeof fake.TrackedApplication>; options: TemperaRuntimeOptions };
const mounted: Mounted[] = [];
const mount = async (overrides: Partial<TemperaRuntimeOptions> = {}) => {
    const options: TemperaRuntimeOptions = {
        host: sizedHost(800, 450),
        song: songA,
        tuning: { ...DEFAULT_TEMPERA_TUNING },
        currentTime: motionValue(0),
        lyricsFontScale: 1,
        staticMode: false,
        paused: false,
        renderScale: 1,
        antialias: false,
        songTitle: '夜曲',
        ...overrides,
    };
    const runtime = await TemperaPixiRuntime.create(options);
    const app = required(fake.apps.at(-1));
    const entry = { runtime, app, options };
    mounted.push(entry);
    return entry;
};
/** ticker 上的帧回调：运行时每帧跑的就是它。 */
const frameOf = (app: InstanceType<typeof fake.TrackedApplication>) => required(app.ticker.add.mock.calls.at(0)?.[0]) as () => void;

beforeEach(() => {
    fake.trace.length = 0;
    fake.apps.length = 0;
    fake.observers.length = 0;
    fake.scenes.length = 0;
    fake.overlays.length = 0;
    fake.transitionFrame.wipe = 0;
    vi.clearAllMocks();
    fake.setInitGate(Promise.resolve());
    fake.setImageLoad(async () => {
        fake.note('images.load');
    });
    vi.stubGlobal('ResizeObserver', fake.ResizeObserver);
    fake.loadPixi.mockImplementation(async () => ({
        Container: fake.Node,
        Application: fake.TrackedApplication,
        RendererType: { WEBGL: 1 },
    }));
    fake.makeContext.mockImplementation(async () => ({ context: {} }));
    fake.link.mockImplementation(async () => {
        fake.note('link');
    });
});

afterEach(() => {
    mounted.splice(0).forEach(({ runtime }) => runtime.destroy());
    document.body.replaceChildren();
    vi.unstubAllGlobals();
    vi.useRealTimers();
});

describe('凝彩运行时的第一帧', () => {
    it('建上下文要后缓冲：交给建上下文的和交给 Pixi init 的是同一份选项；图层按场景、片尾卡、墨染、画框叠', async () => {
        const { app } = await mount();

        const context = { backgroundAlpha: 0, antialias: false, powerPreference: 'high-performance', useBackBuffer: true };
        expect(fake.makeContext).toHaveBeenCalledTimes(1);
        expect(fake.makeContext.mock.calls.at(0)?.slice(1)).toEqual([context, undefined]);
        expect(app.initOptions).toMatchObject({ ...context, autoStart: false, preference: 'webgl' });
        // 场景层是运行时自己 new 出来的容器，没有名字：段落场景交叠时按段落序号叠放。
        const [scenes, credits, ink, overlay] = app.stage.children;
        expect(scenes?.sortableChildren).toBe(true);
        expect([credits?.name, ink?.name, overlay?.name]).toEqual(['credits', 'ink', 'overlay']);
        expect(app.stage.children).toHaveLength(4);
    });

    it('图片纹理读完才量尺寸、画第一帧；倍率吸附到纹理池的档位；画出来之后画布才放上页面', async () => {
        const { app, options } = await mount();
        const resizeAt = fake.trace.findIndex(entry => entry.startsWith('resize:'));

        expect(fake.trace.slice(0, resizeAt + 1)).toEqual(['images.load', `resize:800x450@${snapped(options.tuning)}`]);
        expect(app.renderer.resize).toHaveBeenCalledWith(800, 450, snapped(options.tuning));
        expect(options.host.contains(app.canvas)).toBe(true);
        // 第一帧把当前段落的场景建出来。
        expect(fake.buildScene).toHaveBeenCalledTimes(1);
    });
});

describe('凝彩运行时的图片纹理', () => {
    it('建上下文期间被取消（还没开始读图片纹理）：纹理池跟着图层一起收掉，应用只销毁这一次，拒绝的仍是 AbortError', async () => {
        const controller = new AbortController();
        let finishInit: () => void = () => { };
        fake.setInitGate(new Promise<void>((resolve) => {
            finishInit = resolve;
        }));

        const pending = TemperaPixiRuntime.create({
            host: sizedHost(800, 450),
            song: songA,
            tuning: { ...DEFAULT_TEMPERA_TUNING },
            currentTime: motionValue(0),
            lyricsFontScale: 1,
            staticMode: false,
            paused: false,
            renderScale: 1,
            antialias: false,
            signal: controller.signal,
        });
        await vi.waitFor(() => expect(required(fake.apps.at(-1)).init).toHaveBeenCalledTimes(1));
        const app = required(fake.apps.at(-1));
        controller.abort();
        finishInit();

        await expect(pending).rejects.toMatchObject({ name: 'AbortError', message: 'Tempera runtime creation was cancelled' });

        // 图片一张都没开始读，纹理池却要已经在：收尾才走得完整条链，显卡那边的应用不会漏。
        expect(app.destroy).toHaveBeenCalledTimes(1);
        expect(fake.trace).toEqual(['app.stop', 'ticker.remove', 'credits.dispose', 'overlay.release', 'ink.destroy', 'images.destroy', 'app.destroy']);
        expect(app.renderer.resize).not.toHaveBeenCalled();
        expect(app.canvas.isConnected).toBe(false);
    });

    it('加载中被取消：还没量尺寸就停手，以 AbortError 拒绝，纹理池、图层和应用都收掉，画布不上页面', async () => {
        const controller = new AbortController();
        let finishLoading: () => void = () => { };
        fake.setImageLoad(() => new Promise<void>((resolve) => {
            fake.note('images.load');
            finishLoading = resolve;
        }));

        const pending = TemperaPixiRuntime.create({
            host: sizedHost(800, 450),
            song: songA,
            tuning: { ...DEFAULT_TEMPERA_TUNING },
            currentTime: motionValue(0),
            lyricsFontScale: 1,
            staticMode: false,
            paused: false,
            renderScale: 1,
            antialias: false,
            signal: controller.signal,
        });
        await vi.waitFor(() => expect(fake.trace).toEqual(['images.load']));
        controller.abort();
        finishLoading();

        await expect(pending).rejects.toMatchObject({ name: 'AbortError', message: 'Tempera runtime creation was cancelled' });

        const app = required(fake.apps.at(-1));
        expect(fake.trace.slice(1)).toEqual(['app.stop', 'ticker.remove', 'credits.dispose', 'overlay.release', 'ink.destroy', 'images.destroy', 'app.destroy']);
        expect(app.renderer.resize).not.toHaveBeenCalled();
        expect(app.canvas.isConnected).toBe(false);
    });

    it('加载出了错：原样重抛，运行时收干净，什么都没装', async () => {
        fake.setImageLoad(async () => {
            throw new Error('image decode failed');
        });

        await expect(TemperaPixiRuntime.create({
            host: sizedHost(800, 450),
            song: songA,
            tuning: { ...DEFAULT_TEMPERA_TUNING },
            currentTime: motionValue(0),
            lyricsFontScale: 1,
            staticMode: false,
            paused: false,
            renderScale: 1,
            antialias: false,
        })).rejects.toThrow('image decode failed');

        const app = required(fake.apps.at(-1));
        expect(fake.trace).toEqual(['app.stop', 'ticker.remove', 'credits.dispose', 'overlay.release', 'ink.destroy', 'images.destroy', 'app.destroy']);
        expect(app.renderer.resize).not.toHaveBeenCalled();
        expect(app.canvas.isConnected).toBe(false);
    });
});

const resizeHost = (host: HTMLDivElement, width: number, height: number) => {
    Object.defineProperty(host, 'clientWidth', { value: width, configurable: true });
    Object.defineProperty(host, 'clientHeight', { value: height, configurable: true });
};

describe('凝彩运行时跟随尺寸', () => {
    it('交接备到一半时尺寸变了：备好的场景是按旧尺寸建的，连片尾卡一起丢掉；渲染器按吸附后的倍率跟上，旧场景清空后重画片尾卡与画框，下一帧切歌时现建', async () => {
        const { runtime, app, options } = await mount();
        const frame = frameOf(app);
        const handover = runtime.swapSong(songB);
        frame();
        const staged = required(fake.scenes.at(-1));
        // 第一帧量完尺寸就画了一张片尾卡（1 号）；交接备场景那一帧备的是 2 号。
        expect(fake.trace.filter((entry) => entry.startsWith('credits.build:'))).toEqual(['credits.build:夜曲:1', 'credits.build:夜曲:2']);
        fake.trace.length = 0;

        resizeHost(options.host, 1200, 675);
        required(fake.observers.at(0)).callback();

        expect(app.renderer.resize).toHaveBeenCalledWith(1200, 675, snapped(options.tuning, 1200, 675));
        expect(staged.container.destroyed).toBe(true);
        expect(fake.trace.filter((entry) => entry.startsWith('credits.destroyView:') || entry.startsWith('credits.build:') || entry.startsWith('credits.adopt:') || entry === 'overlay.draw'))
            .toEqual(['credits.destroyView:2', 'credits.build:夜曲:3', 'credits.adopt:3', 'overlay.draw']);
        // 交接没作废：下一帧照常切到新歌，场景对着新尺寸现建。
        frame();
        await handover;
        expect(options.song).toBe(songB);
        expect(fake.scenes.at(-1)?.container.name.startsWith('scene:b:')).toBe(true);
    });

    it('暂停中尺寸变了：只补画一帧，不排防抖重建（旧布局已经清掉，没有留到期的重建）', async () => {
        const { app, options } = await mount({ paused: true });
        expect(app.renderer.render).toHaveBeenCalledTimes(1);

        vi.useFakeTimers();
        resizeHost(options.host, 1200, 675);
        required(fake.observers.at(0)).callback();
        vi.advanceTimersByTime(1000);

        expect(app.renderer.render).toHaveBeenCalledTimes(2);
        expect(fake.trace).not.toContain('app.start');
    });
});

describe('凝彩运行时换歌', () => {
    it('真正的换歌走两帧交接：第一帧连片尾卡一起备好新歌当前段落的场景，第二片段尾卡装上备好的那张，旧场景之后一帧销毁一个', async () => {
        const { runtime, app, options } = await mount({ currentTime: motionValue(12) });
        const frame = frameOf(app);
        const live = required(fake.scenes.at(-1));
        let settled = false;

        const handover = runtime.swapSong(songB).then(() => {
            settled = true;
        });
        frame();
        expect(settled).toBe(false);
        expect(options.song).toBe(songA);
        const staged = required(fake.scenes.at(-1));
        const index = findTemperaParagraphIndexAtTime(songB.program, 12);
        expect(staged.container.name).toBe(`scene:b:${required(songB.program.paragraphs[index]).id ?? '?'}`);
        expect(staged.container.visible).toBe(false);
        expect(live.container.destroyed).toBe(false);

        frame();
        await handover;

        expect(settled).toBe(true);
        expect(options.song).toBe(songB);
        // 切过去的那一帧场景亮着，片尾卡是备好的第二张。
        expect(staged.container.visible).toBe(true);
        expect(fake.trace).toContain('credits.adopt:2');
        expect(fake.trace).toContain(`destroy:${live.container.name}`);
    });

    it('交接中途被取消：不等下一帧，立即切到新歌，备好的场景亮着、备好的片尾卡装上', async () => {
        const { runtime, app, options } = await mount();
        const frame = frameOf(app);
        const controller = new AbortController();
        const handover = runtime.swapSong(songB, controller.signal);
        frame();
        const staged = required(fake.scenes.at(-1));
        expect(staged.container.visible).toBe(false);
        fake.trace.length = 0;

        controller.abort();
        await handover;

        expect(options.song).toBe(songB);
        expect(staged.container.visible).toBe(true);
        expect(staged.container.destroyed).toBe(false);
        expect(fake.trace.filter((entry) => entry.startsWith('credits.adopt:') || entry.startsWith('destroy:scene:') || entry.startsWith('credits.destroyView:')))
            .toEqual(['credits.adopt:2']);
    });

    it('备好的片尾卡装上去之后归片尾卡层：它旁边建的那个场景之后被换下，不连带销毁片尾卡', async () => {
        const { runtime, app, options } = await mount();
        const frame = frameOf(app);

        const handover = runtime.swapSong(songB);
        frame();
        frame();
        await handover;
        const adopted = required(fake.scenes.at(-1));
        expect(fake.trace).toContain('credits.adopt:2');
        expect(fake.trace).not.toContain('credits.destroyView:2');
        fake.trace.length = 0;

        // 播到很后面：当前段落离它超过一段，缓存把它换下。
        options.currentTime.set(1000);
        frame();
        frame();
        frame();

        expect(adopted.container.destroyed).toBe(true);
        expect(fake.trace.filter((entry) => entry.startsWith('credits.destroyView:') || entry === 'credits.dispose')).toEqual([]);
    });

    it('同一个 seed（封面色解析出来了）：直接替换，清旧场景，重画片尾卡；主题没变画框不重画', async () => {
        const { runtime, options } = await mount();
        const live = required(fake.scenes.at(-1));
        fake.trace.length = 0;
        const retuned: TemperaSongContext = { ...songA, coverColors: ['#111111'] };

        await runtime.swapSong(retuned);

        expect(options.song).toBe(retuned);
        expect(live.container.destroyed).toBe(true);
        expect(fake.trace).toContain(`destroy:${live.container.name}`);
        expect(fake.trace.filter((entry) => entry.startsWith('credits.build:'))).toHaveLength(1);
        expect(fake.trace).not.toContain('overlay.draw');
    });

    it('擦除块盖到一半时切到空程序（关了文字）：没有转场替这一块收场，下一帧把它收掉', async () => {
        const { runtime, app, options } = await mount();
        const frame = frameOf(app);
        const overlay = required(fake.overlays.at(-1));
        // 只看转场之后：第一帧没有转场，记下的那一次不算。
        overlay.wipes.length = 0;
        // 擦除块正盖严的那一帧：行程 1，颜色是当前段落的第三色。
        fake.transitionFrame.wipe = 1;
        frame();
        expect(overlay.wipes).toEqual([[1, 0, 800, 450, '#000000']]);

        // 同一个 seed、同一个主题，直接替换，不走交接；新程序一段都没有。
        await runtime.swapSong({ ...songA, program: { ...songA.program, paragraphs: [] } });

        expect(options.song.program.paragraphs).toHaveLength(0);
        frame();
        // 行程归零的这一次调用在画框层上只做一件事：把那块擦除藏起来。
        expect(overlay.wipes).toEqual([
            [1, 0, 800, 450, '#000000'],
            [0, 0, 800, 450, '#000000'],
        ]);
    });
});

describe('凝彩运行时的设置与销毁', () => {
    it('静态模式编在场景里，就地改不了：setStaticMode 不动选项', async () => {
        const { runtime, options } = await mount();

        // 外壳按骨架的签名带着参数调；凝彩的覆写不接。
        (runtime as { setStaticMode(mode: boolean): void }).setStaticMode(true);

        expect(options.staticMode).toBe(false);
    });

    it('只动角标开关：场景不重建，画框重画', async () => {
        const { runtime } = await mount();
        const live = required(fake.scenes.at(-1));
        const built = fake.buildScene.mock.calls.length;
        fake.trace.length = 0;

        runtime.setTuning({ ...DEFAULT_TEMPERA_TUNING, showCornerMarks: !DEFAULT_TEMPERA_TUNING.showCornerMarks });

        expect(live.container.destroyed).toBe(false);
        expect(fake.trace.filter((entry) => entry === 'overlay.draw')).toHaveLength(1);
        expect(fake.buildScene).toHaveBeenCalledTimes(built);
    });

    it('按顺序收尾：停 ticker、摘尺寸观察、销毁缓存场景，再放片尾卡层、画框、墨染、图片纹理，最后销毁应用；销毁后幂等', async () => {
        const { runtime, app } = await mount();
        const live = required(fake.scenes.at(-1));
        fake.trace.length = 0;

        runtime.destroy();

        expect(fake.trace).toEqual([
            'observer.disconnect',
            'app.stop',
            'ticker.remove',
            `destroy:${live.container.name}`,
            'credits.dispose',
            'overlay.release',
            'ink.destroy',
            'images.destroy',
            'app.destroy',
        ]);
        expect(app.destroy).toHaveBeenCalledTimes(1);

        fake.trace.length = 0;
        runtime.destroy();
        (runtime as { setStaticMode(mode: boolean): void }).setStaticMode(true);
        runtime.setTuning({ ...DEFAULT_TEMPERA_TUNING, showCornerMarks: false });
        runtime.setSongMetadata({ title: '别的歌' });
        await runtime.swapSong(songB);

        expect(fake.trace).toEqual([]);
        expect(app.destroy).toHaveBeenCalledTimes(1);
    });
});
