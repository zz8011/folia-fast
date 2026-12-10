// @vitest-environment jsdom
import { motionValue } from 'framer-motion';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_SONNET_TUNING } from '@/types';
import type { Line, LyricRenderScale, SonnetTuning, Theme } from '@/types';
import { snapResolutionToTexturePool } from '@/components/visualizer/pixi/pixiTextureBudget';
import { resolveLyricPixelRatio } from '@/utils/lyricRenderQuality';
import {
    SONNET_SONG_SWAP_MS,
    SonnetPixiRuntime,
    type SonnetRuntimeOptions,
    type SonnetSongContext,
} from '@/components/visualizer/sonnet/createSonnetPixiRuntime';
import { sonnetDebugState } from '@/components/visualizer/sonnet/sonnetDebug';
import { compileSonnetProgram, findSonnetParagraphIndexAtTime } from '@/components/visualizer/sonnet/sonnetProgram';

// test/unit/visualizer/sonnet/sonnetRuntimeLifecycle.test.ts
// 商籁运行时接在公共骨架（pixi/pixiSceneRuntime.ts）上之后的生命周期：图标纹理读完才量尺寸、换歌是自己那一段墙钟遮盖溶解、
// 尺寸变了就地清场景、静态模式就地改不了、销毁的顺序与幂等。
// Pixi 应用、图标纹理、场景构建、片尾卡和画框换成按先后记事的替身，只看运行时按什么顺序动它们。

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

    /** 换歌时压在最上面的那块盖子。 */
    class Graphics extends Node {
        clear = vi.fn();
        rect = vi.fn(() => this);
        fill = vi.fn(() => this);
        constructor() {
            super('cover');
        }
    }
    class Color {
        static shared = new Color();
        setValue = vi.fn(() => this);
        toNumber = vi.fn(() => 0xffffff);
    }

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

    /** 场景替身：容器里一个字、一个 shot，没有滤镜。 */
    const scenes: Scene[] = [];
    const buildScene = vi.fn(() => {
        const container = new Node(`scene:${scenes.length + 1}`);
        container.addChild(new Node('glyph'));
        const scene: Scene = {
            container,
            shots: [{ container: new Node('shot'), haloLayer: new Node('halo'), debugInfo: { id: 'shot-0' } }],
            postProcessFilters: [],
            activeShotIndex: -1,
            transitionBlurFilter: null,
            transitionGlitchEffect: null,
        };
        scenes.push(scene);
        return scene;
    });
    type Scene = {
        container: Node;
        shots: { container: Node; haloLayer: Node; debugInfo: { id: string } }[];
        postProcessFilters: [];
        activeShotIndex: number;
        transitionBlurFilter: null;
        transitionGlitchEffect: null;
    };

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
        Graphics,
        Color,
        TrackedApplication,
        apps,
        buildScene,
        scenes,
        ResizeObserver,
        observers,
        loadPixi: vi.fn<() => Promise<unknown>>(),
        makeContext: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
        link: vi.fn<(...args: unknown[]) => Promise<void>>(),
        loadIcons: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
        releaseIconUrls: vi.fn<(...args: unknown[]) => void>(),
        buildPoster: vi.fn<(...args: unknown[]) => unknown>(),
        drawFrameOverlay: vi.fn<(...args: unknown[]) => void>(),
        outroBlurClear: vi.fn(),
        updateShot: vi.fn(),
    };
});

vi.mock('@/components/visualizer/pixi/loadPixi', () => ({ loadPixi: fake.loadPixi }));
vi.mock('@/components/visualizer/pixi/pixiWebGLContext', () => ({ makePixiContext: fake.makeContext }));
vi.mock('@/components/visualizer/pixi/pixiProgramLinks', () => ({ linkPixiPrograms: fake.link }));
vi.mock('@/components/visualizer/sonnet/sonnetSceneBuilder', () => ({ buildSonnetScene: fake.buildScene }));
vi.mock('@/components/visualizer/sonnet/sonnetCredits', async (importOriginal) => ({
    ...await importOriginal<Record<string, unknown>>(),
    buildSonnetCreditsPoster: fake.buildPoster,
}));
vi.mock('@/components/visualizer/sonnet/sonnetBeatFx', () => ({ createSonnetBeatFxReader: () => () => null }));
vi.mock('@/components/visualizer/sonnet/sonnetShotFrame', async (importOriginal) => ({
    ...await importOriginal<Record<string, unknown>>(),
    updateSonnetShot: fake.updateShot,
}));
vi.mock('@/components/visualizer/sonnet/sonnetSceneFrame', () => ({
    findSonnetActiveShotIndex: () => 0,
    resolveSonnetSceneTransitionFrame: () => ({ alpha: 1, x: 0, y: 0, scale: 1, rotation: 0, blur: 0, glitch: 0, glitchSeed: 0 }),
}));
vi.mock('@/components/visualizer/sonnet/sonnetFrameOverlay', () => ({ drawSonnetFrameOverlay: fake.drawFrameOverlay }));
vi.mock('@/components/visualizer/sonnet/sonnetOutroBlur', () => ({
    SonnetOutroBlur: class {
        isOn = () => false;
        clear = fake.outroBlurClear;
        update() { }
    },
}));
vi.mock('@/components/visualizer/sonnet/sonnetIconTextures', () => ({
    loadSonnetIconTextures: fake.loadIcons,
    releaseSonnetIconUrls: fake.releaseIconUrls,
}));

const required = <T>(value: T | null | undefined): T => {
    if (value === null || value === undefined) throw new Error('缺了应有的值');
    return value;
};

const themeA = { name: 'a', backgroundColor: '#101010', primaryColor: '#ffffff', accentColor: '#ff0000' } as unknown as Theme;
const themeB = { name: 'b', backgroundColor: '#202020', primaryColor: '#ffffff', accentColor: '#00ff00' } as unknown as Theme;

const lines = (prefix: string): Line[] => Array.from({ length: 5 }, (_, index) => ({
    id: `${prefix}-${index}`,
    startTime: index * 10,
    endTime: index * 10 + 8,
    fullText: `${prefix}${index}`,
    words: [],
    isChorus: false,
})) as Line[];
const songOf = (seed: string, theme: Theme): SonnetSongContext => ({
    seed,
    theme,
    program: compileSonnetProgram(lines(seed), seed),
});
const songA = songOf('a', themeA);
const songB = songOf('b', themeB);

/** 这一档 tuning、这个视口下吸附到纹理池档位的渲染倍率。 */
const snapped = (tuning: SonnetTuning, width = 800, height = 450) =>
    snapResolutionToTexturePool(width, height, resolveLyricPixelRatio(tuning.textureResolution, 1));

/** 量得出尺寸的宿主：jsdom 的 clientWidth / clientHeight 永远是 0，这里直接写死。 */
const sizedHost = (width: number, height: number) => {
    const host = document.body.appendChild(document.createElement('div'));
    Object.defineProperty(host, 'clientWidth', { value: width, configurable: true });
    Object.defineProperty(host, 'clientHeight', { value: height, configurable: true });
    return host;
};
const resizeHost = (host: HTMLDivElement, width: number, height: number) => {
    Object.defineProperty(host, 'clientWidth', { value: width, configurable: true });
    Object.defineProperty(host, 'clientHeight', { value: height, configurable: true });
};

/** 只留能说明顺序的事：谁先卸载、谁被销毁、片尾卡和画框重画、图标放掉。 */
const milestones = () => fake.trace.filter(entry => entry.startsWith('destroy:') || entry.startsWith('unload:')
    || entry.startsWith('credits.build:') || entry === 'overlay.draw' || entry.startsWith('icons.release:'));

/** 换歌溶解按墙钟走：用例自己拨这个表。 */
let now = 0;

type Mounted = { runtime: SonnetPixiRuntime; app: InstanceType<typeof fake.TrackedApplication>; options: SonnetRuntimeOptions };
const mounted: Mounted[] = [];
const mount = async (overrides: Partial<SonnetRuntimeOptions> = {}) => {
    const options: SonnetRuntimeOptions = {
        host: sizedHost(800, 450),
        song: songA,
        tuning: { ...DEFAULT_SONNET_TUNING },
        antialiasMode: 'auto',
        smartBeatEnabled: false,
        currentTime: motionValue(0),
        lyricsFontScale: 1,
        staticMode: false,
        transparentBackground: false,
        paused: false,
        renderScale: 1,
        antialias: true,
        songTitle: '夜曲',
        ...overrides,
    };
    const runtime = await SonnetPixiRuntime.create(options);
    const app = required(fake.apps.at(-1));
    const entry = { runtime, app, options };
    mounted.push(entry);
    return entry;
};
/** ticker 上的帧回调：运行时每帧跑的就是它。 */
const frameOf = (app: InstanceType<typeof fake.TrackedApplication>) => required(app.ticker.add.mock.calls.at(0)?.[0]) as () => void;
/** 新主题的图标读完、盖子还没起：溶解从这一刻开始计时。 */
const beginDissolve = async (runtime: SonnetPixiRuntime, song: SonnetSongContext, signal?: AbortSignal) => {
    const { handover, isSettled } = beginSwap(runtime, song, signal);
    // 等新歌的图标读完、盖子起好（swapSong 里 await 之后才建溶解）。
    await vi.waitFor(() => expect(fake.loadIcons).toHaveBeenCalledTimes(2));
    for (let tick = 0; tick < 20; tick++) await Promise.resolve();
    return { handover, isSettled };
};
const beginSwap = (runtime: SonnetPixiRuntime, song: SonnetSongContext, signal?: AbortSignal) => {
    now += 10_000;
    let settled = false;
    const handover = runtime.swapSong(song, signal).then(() => {
        settled = true;
    });
    return { handover, isSettled: () => settled };
};

beforeEach(() => {
    fake.trace.length = 0;
    fake.apps.length = 0;
    fake.observers.length = 0;
    fake.scenes.length = 0;
    sonnetDebugState.activeShot = null;
    sonnetDebugState.paragraphIndex = -1;
    vi.clearAllMocks();
    vi.stubGlobal('ResizeObserver', fake.ResizeObserver);
    now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    fake.loadPixi.mockImplementation(async () => ({
        Container: fake.Node,
        Graphics: fake.Graphics,
        Color: fake.Color,
        Application: fake.TrackedApplication,
        RendererType: { WEBGL: 1 },
    }));
    fake.makeContext.mockImplementation(async () => ({ context: {} }));
    fake.link.mockImplementation(async () => {
        fake.note('link');
    });
    fake.loadIcons.mockImplementation(async (...args: unknown[]) => {
        const theme = required(args[1] as Theme);
        fake.note(`icons.load:${theme.name}`);
        return { textures: new Map([['mark', {}]]), urls: new Set([`blob:${theme.name}`]) };
    });
    fake.releaseIconUrls.mockImplementation((...args: unknown[]) => {
        fake.note(`icons.release:${[...required(args[1] as Set<string>)].join(',')}`);
    });
    fake.buildPoster.mockImplementation(() => {
        fake.note('credits.build:夜曲');
        return new fake.Node('credits-poster');
    });
    fake.drawFrameOverlay.mockImplementation(() => {
        fake.note('overlay.draw');
    });
});

afterEach(() => {
    mounted.splice(0).forEach(({ runtime }) => runtime.destroy());
    document.body.replaceChildren();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

describe('商籁运行时的第一帧', () => {
    it('建上下文只要骨架的缺省选项（不跟凝彩一样要后缓冲）；图层按场景、片尾卡、画框叠', async () => {
        const { app } = await mount();
        const context = { backgroundAlpha: 0, antialias: true, powerPreference: 'high-performance' };

        expect(fake.makeContext.mock.calls.at(0)?.slice(1)).toEqual([context, undefined]);
        expect(app.initOptions).toMatchObject({ ...context, autoStart: false, preference: 'webgl' });
        expect(app.initOptions).not.toHaveProperty('useBackBuffer');
        // 三个容器都是运行时自己 new 出来的，没有名字：按谁挂着什么认。
        const [scenes, credits] = app.stage.children;
        expect(app.stage.children).toHaveLength(3);
        expect(scenes?.children.map(child => child.name)).toEqual(['scene:1']);
        expect(credits?.children.map(child => child.name)).toEqual(['credits-poster']);
    });

    it('主题图标读完才量尺寸、画第一帧；倍率吸附到纹理池的档位；画出来之后画布才放上页面', async () => {
        const { app, options } = await mount();
        const resizeAt = fake.trace.findIndex(entry => entry.startsWith('resize:'));

        expect(fake.trace.slice(0, resizeAt + 1)).toEqual(['icons.load:a', `resize:800x450@${snapped(options.tuning)}`]);
        expect(options.host.contains(app.canvas)).toBe(true);
        // 第一帧把当前段落的场景建出来，开发面板读的就是它。
        expect(fake.buildScene).toHaveBeenCalledTimes(1);
        expect(fake.scenes.at(-1)?.container.visible).toBe(true);
        expect(sonnetDebugState.paragraphIndex).toBe(0);
        expect(sonnetDebugState.activeShot).toEqual({ id: 'shot-0' });
    });
});

describe('商籁运行时换歌', () => {
    it('真正的换歌是一整段墙钟遮盖溶解：盖到一半之前备好新歌当前段落的场景（藏着），盖严的那一帧切过去，盖子退干净了交接才了结', async () => {
        const { runtime, app, options } = await mount();
        const frame = frameOf(app);
        const live = required(fake.scenes.at(-1));
        const liveId = live.container.name;
        const { handover, isSettled } = await beginDissolve(runtime, songB);
        expect(findSonnetParagraphIndexAtTime(songB.program, 0)).toBe(0);
        fake.trace.length = 0;

        now += SONNET_SONG_SWAP_MS * 0.2;
        frame();
        // 盖子压在所有图层上面，按进度 0 → 1 → 0：此刻才盖到四成，旧歌还在画。
        const cover = required(app.stage.children.at(-1));
        expect(cover.name).toBe('cover');
        expect(cover.alpha).toBeCloseTo(0.4, 10);
        expect(fake.buildScene).toHaveBeenCalledTimes(1);
        expect(options.song).toBe(songA);

        now += SONNET_SONG_SWAP_MS * 0.2;
        frame();
        // 备的是新歌当前段落（时刻 0 在第 0 段）的场景，藏在场景层上。
        const staged = required(fake.scenes.at(-1));
        // 溶解期间不预建邻段：这是第 2 个建出来的场景。
        expect(fake.scenes.length).toBe(2);
        expect(staged).not.toBe(live);
        expect(staged.container.visible).toBe(false);
        expect(options.song).toBe(songA);
        expect(isSettled()).toBe(false);

        fake.trace.length = 0;
        now += SONNET_SONG_SWAP_MS * 0.1;
        frame();
        expect(cover.alpha).toBeCloseTo(1, 10);
        expect(options.song).toBe(songB);
        expect(staged.container.visible).toBe(true);
        expect(milestones()).toEqual([
            'icons.release:blob:a',
            'unload:glyph',
            'destroy:glyph',
            `destroy:${liveId}`,
            'destroy:credits-poster',
            'credits.build:夜曲',
            'overlay.draw',
        ]);
        expect(isSettled()).toBe(false);

        fake.trace.length = 0;
        now += SONNET_SONG_SWAP_MS * 0.25;
        frame();
        // 切过去之后盖子往回退。
        expect(cover.alpha).toBeCloseTo(0.5, 10);
        expect(milestones()).toEqual([]);
        expect(isSettled()).toBe(false);

        now += SONNET_SONG_SWAP_MS * 0.25;
        frame();
        await handover;
        expect(isSettled()).toBe(true);
        expect(milestones()).toEqual(['destroy:cover']);
        expect(app.stage.children).toHaveLength(3);
    });

    it('暂停中换歌：盖子按墙钟走，溶解期间 ticker 跑起来，了结时把暂停交还', async () => {
        const { runtime, app } = await mount({ paused: true });
        const frame = frameOf(app);
        const { handover } = await beginDissolve(runtime, songB);
        expect(app.start).toHaveBeenCalledTimes(1);
        expect(app.stop).not.toHaveBeenCalled();

        now += SONNET_SONG_SWAP_MS * 0.4;
        frame();
        now += SONNET_SONG_SWAP_MS * 0.1;
        frame();
        now += SONNET_SONG_SWAP_MS * 0.5;
        frame();
        await handover;

        expect(app.stop).toHaveBeenCalledTimes(1);
        expect(app.destroy).not.toHaveBeenCalled();
    });

    it('交接中途被取消：立即切到新歌（备好的场景直接用上），盖子摘掉，等交接的人照常了结', async () => {
        const { runtime, app, options } = await mount();
        const frame = frameOf(app);
        const controller = new AbortController();
        const { handover } = await beginDissolve(runtime, songB, controller.signal);

        now += SONNET_SONG_SWAP_MS * 0.4;
        frame();
        const staged = required(fake.scenes.at(-1));
        fake.trace.length = 0;
        controller.abort();
        await handover;

        expect(options.song).toBe(songB);
        expect(staged.container.visible).toBe(true);
        expect(milestones().slice(-3)).toEqual(['credits.build:夜曲', 'overlay.draw', 'destroy:cover']);
        // 没在暂停里：ticker 不受影响。
        expect(app.stop).not.toHaveBeenCalled();
    });

    it('同一个 seed（主题改了）：不走溶解，直接换过去', async () => {
        const { runtime, app, options } = await mount();
        const live = required(fake.scenes.at(-1));
        const retuned: SonnetSongContext = { ...songA, theme: themeB };
        fake.trace.length = 0;

        await runtime.swapSong(retuned);

        expect(options.song).toBe(retuned);
        // 先放旧主题的图标，再清场景、重画片尾卡和画框；没有盖子。
        expect(milestones()).toEqual([
            'icons.release:blob:a',
            'unload:glyph',
            'destroy:glyph',
            `destroy:${live.container.name}`,
            'destroy:credits-poster',
            'credits.build:夜曲',
            'overlay.draw',
        ]);
        expect(app.stage.children.some(child => child.name === 'cover')).toBe(false);
    });

    it('换歌等图标的工夫运行时被销毁：这一回什么都不换，刚读的图标放掉', async () => {
        const { runtime, options } = await mount();
        let finishLoading: (value: unknown) => void = () => { };
        fake.loadIcons.mockImplementationOnce(() => new Promise((resolve) => {
            finishLoading = resolve;
        }));
        const handover = runtime.swapSong(songB);
        await vi.waitFor(() => expect(fake.loadIcons).toHaveBeenCalledTimes(2));

        runtime.destroy();
        fake.trace.length = 0;
        finishLoading({ textures: new Map(), urls: new Set(['blob:b']) });
        await handover;

        expect(options.song).toBe(songA);
        expect(milestones()).toEqual(['icons.release:blob:b']);
        expect(required(fake.apps.at(-1)).destroy).toHaveBeenCalledTimes(1);
    });
});

describe('商籁运行时跟随尺寸与设置', () => {
    it('溶解备到一半时尺寸变了：备好的场景是按旧尺寸建的，丢掉；旧场景清空后重画片尾卡与画框，溶解照常往下走、切的时候现建', async () => {
        const { runtime, app, options } = await mount();
        const frame = frameOf(app);
        const live = required(fake.scenes.at(-1));
        const { handover } = await beginDissolve(runtime, songB);
        now += SONNET_SONG_SWAP_MS * 0.4;
        frame();
        const staged = required(fake.scenes.at(-1));
        fake.trace.length = 0;

        resizeHost(options.host, 1200, 675);
        required(fake.observers.at(0)).callback();

        expect(app.renderer.resize).toHaveBeenCalledWith(1200, 675, snapped(options.tuning, 1200, 675));
        expect(staged.container.destroyed).toBe(true);
        expect(milestones()).toEqual([
            'unload:glyph',
            'destroy:glyph',
            `destroy:${staged.container.name}`,
            'unload:glyph',
            'destroy:glyph',
            `destroy:${live.container.name}`,
            'destroy:credits-poster',
            'credits.build:夜曲',
            'overlay.draw',
        ]);

        now += SONNET_SONG_SWAP_MS * 0.2;
        frame();
        now += SONNET_SONG_SWAP_MS * 0.4;
        frame();
        await handover;
        expect(options.song).toBe(songB);
        // 对着新尺寸现建的那一个（第 3 个）切上去之后亮着；第 4 个是交接了结后空闲帧预建的下一段，藏着。
        const adopted = required(fake.scenes[2]);
        expect(adopted.container.visible).toBe(true);
        expect(adopted.container.destroyed).toBe(false);
        expect(required(fake.scenes[3]).container.visible).toBe(false);
        expect(fake.buildScene).toHaveBeenCalledTimes(4);
    });

    it('换了分辨率倍数之后宿主没变又来了尺寸观察：骨架认得现在的倍率，不再重设渲染器、不再清场景重画', async () => {
        const { runtime, app, options } = await mount();
        const atScale = (scale: LyricRenderScale) => snapResolutionToTexturePool(800, 450, resolveLyricPixelRatio(options.tuning.textureResolution, scale));
        // 前提：这一档在这个视口下，2 倍确实落在和 1 倍不同的纹理池档位上。
        expect(atScale(2)).not.toBe(atScale(1));
        const resizes = () => app.renderer.resize.mock.calls.length;
        const before = resizes();

        runtime.setRenderScale(2);
        expect(app.renderer.resize.mock.calls.slice(before)).toEqual([[800, 450, atScale(2)]]);
        fake.trace.length = 0;

        required(fake.observers.at(0)).callback();

        expect(resizes()).toBe(before + 1);
        // 渲染器没被重设，片尾卡、画框和场景也就没有被当成换了密度再清一遍、重画一遍。
        expect(milestones()).toEqual([]);
    });

    it('静态模式编在场景里，就地改不了：setStaticMode 不动选项', async () => {
        const { runtime, options } = await mount();

        // 外壳按骨架的签名带着参数调；商籁的覆写不接。
        (runtime as { setStaticMode(mode: boolean): void }).setStaticMode(true);

        expect(options.staticMode).toBe(false);
    });

    it('调参表还是同一个对象：什么都不做；换了对象才推给运行时', async () => {
        const { runtime, app, options } = await mount({ paused: true });
        const table: Record<string, number> = { cameraScale: 1.4 };
        const renders = () => app.renderer.render.mock.calls.length;
        const before = renders();

        runtime.setModulation(table);
        expect(options.modulation).toBe(table);
        expect(renders()).toBe(before + 1);

        runtime.setModulation(table);
        expect(renders()).toBe(before + 1);
    });

    it('tuning 换了个对象但内容只差 render：场景不重建；别的项变了才清场景重画', async () => {
        const { runtime, app } = await mount();
        frameOf(app)();
        const live = required(fake.scenes[0]);
        // 多跑一帧：缓存里预建了第 0 段的邻段（第 1 段），重建时两个一起销毁。
        const built = fake.buildScene.mock.calls.length;
        // 每帧片尾卡不在场时都会清一次片尾模糊，所以只看前后差。
        const cleared = fake.outroBlurClear.mock.calls.length;
        fake.trace.length = 0;

        runtime.setTuning({ ...DEFAULT_SONNET_TUNING, render: DEFAULT_SONNET_TUNING.render });
        expect(milestones()).toEqual([]);
        expect(fake.outroBlurClear.mock.calls.length).toBe(cleared);

        runtime.setTuning({ ...DEFAULT_SONNET_TUNING, enableTransitions: !DEFAULT_SONNET_TUNING.enableTransitions });
        expect(live.container.destroyed).toBe(true);
        expect(fake.outroBlurClear.mock.calls.length).toBe(cleared + 1);
        expect(fake.buildScene.mock.calls.length).toBe(built);
        expect(fake.scenes).toHaveLength(2);
        const teardown = fake.scenes.flatMap(scene => ['unload:glyph', 'destroy:glyph', `destroy:${scene.container.name}`]);
        expect(milestones()).toEqual([...teardown, 'destroy:credits-poster', 'credits.build:夜曲', 'overlay.draw']);
        expect(fake.scenes.every(scene => scene.container.destroyed)).toBe(true);
    });
});

describe('商籁运行时的销毁', () => {
    it('按顺序收尾：面板状态复位、停 ticker、摘尺寸观察、销毁缓存场景，再清片尾卡、放主题图标，最后销毁应用；销毁后幂等', async () => {
        const { runtime, app } = await mount();
        const live = required(fake.scenes.at(-1));
        expect(sonnetDebugState.paragraphIndex).toBe(0);
        fake.trace.length = 0;

        runtime.destroy();

        expect(sonnetDebugState.paragraphIndex).toBe(-1);
        expect(sonnetDebugState.activeShot).toBeNull();
        expect(fake.trace).toEqual([
            'observer.disconnect',
            'app.stop',
            'ticker.remove',
            'unload:glyph',
            'destroy:glyph',
            `destroy:${live.container.name}`,
            'destroy:credits-poster',
            'icons.release:blob:a',
            'app.destroy',
        ]);
        expect(app.destroy).toHaveBeenCalledTimes(1);

        fake.trace.length = 0;
        runtime.destroy();
        (runtime as { setStaticMode(mode: boolean): void }).setStaticMode(true);
        runtime.setModulation({ cameraScale: 2 });
        await runtime.swapSong(songB);
        expect(fake.trace).toEqual([]);
        expect(app.destroy).toHaveBeenCalledTimes(1);
    });

    it('溶解中销毁：等交接的人先被放开，备好的场景和给新歌读的图标一并放掉，盖子摘掉', async () => {
        const { runtime, app } = await mount();
        const frame = frameOf(app);
        const live = required(fake.scenes.at(-1));
        const { handover } = await beginDissolve(runtime, songB);
        now += SONNET_SONG_SWAP_MS * 0.4;
        frame();
        const staged = required(fake.scenes.at(-1));
        fake.trace.length = 0;

        runtime.destroy();
        await handover;

        expect(fake.trace).toEqual([
            'observer.disconnect',
            'app.stop',
            'ticker.remove',
            'unload:glyph',
            'destroy:glyph',
            `destroy:${live.container.name}`,
            'icons.release:blob:b',
            'unload:glyph',
            'destroy:glyph',
            `destroy:${staged.container.name}`,
            'destroy:cover',
            'destroy:credits-poster',
            'icons.release:blob:a',
            'app.destroy',
        ]);
    });
});
