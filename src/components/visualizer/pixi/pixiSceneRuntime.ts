// Copyright (c) 2026 chthollyphile
import type { MotionValue } from 'framer-motion';
import type { Application, ApplicationOptions, Container } from 'pixi.js';
import type { LyricRenderScale, Theme } from '../../../types';
import { PixiSceneCache } from '../pixiSceneCache';
import { PixiSongSwap } from '../pixiSongSwap';
import { loadPixi } from './loadPixi';
import { linkPixiPrograms } from './pixiProgramLinks';
import { makePixiContext } from './pixiWebGLContext';

// src/components/visualizer/pixi/pixiSceneRuntime.ts
// 段落场景类 Pixi 运行时的公共骨架（花火、绘光、凝彩、商籁）：建 WebGL 上下文与画布、跟随宿主尺寸、暂停 / 继续、防抖重建，
// 以及按段落缓存场景、换歌就地交接。每帧画什么（夜空、光场、烟花、转场）留在各样式自己的 renderFrame 里，
// 这里只管宿主控制流，样式之间不互相知道对方的存在。

export type PixiModule = Awaited<ReturnType<typeof loadPixi>>;

/** 曲名、艺人、专辑；片尾卡用。 */
export interface PixiSceneMetadata {
    title?: string | null;
    artist?: string | null;
    album?: string | null;
}

/** 一首歌的全部输入；seed 变了才是真正的换歌。 */
export interface PixiSceneSong<TProgram> {
    seed: string | number | undefined;
    program: TProgram;
    theme: Theme;
}

/** 建上下文和跟随宿主要用到的那几项；样式自己的 options 在这之外再带它独有的输入。 */
export interface PixiStageOptions {
    host: HTMLDivElement;
    paused: boolean;
    /** 分辨率倍数；预览传 1。 */
    renderScale: LyricRenderScale;
    /** MSAA：建上下文时定。 */
    antialias: boolean;
    signal?: AbortSignal;
}

/** 建上下文时才定得下、而花火、绘光用不到的选项；凝彩的文字反色 filter 要后缓冲（useBackBuffer）。 */
export type PixiStageContextOptions = Pick<ApplicationOptions, 'useBackBuffer'>;

/** The init options that decide the context's attributes (GlContextSystem.init). */
type ContextOptions = Pick<ApplicationOptions, 'backgroundAlpha' | 'antialias' | 'useBackBuffer' | 'powerPreference'>;

/** 画布量出来的视口大小，CSS 像素。 */
export interface PixiSceneViewport {
    width: number;
    height: number;
}

/**
 * 渲染倍率怎么算：花火、绘光看屏幕的像素密度，凝彩、商籁看画布的视口大小（要吸附纹理池的档位）。
 */
export type PixiSceneResolutionResolver = (
    devicePixelRatio: number,
    scale: LyricRenderScale,
    viewport: PixiSceneViewport,
) => number;

/** 场景要重建时等多久（滑块拖动、窗口拖拽缩放时不每帧重建）。 */
const REBUILD_DEBOUNCE_MS = 220;
const MIN_WIDTH = 320;
const MIN_HEIGHT = 240;

/** 画布尺寸的下限：宿主还没量出尺寸时也按这个建。 */
const hostWidth = (host: HTMLDivElement) => Math.max(host.clientWidth, MIN_WIDTH);
const hostHeight = (host: HTMLDivElement) => Math.max(host.clientHeight, MIN_HEIGHT);

/**
 * 建 Pixi 应用：WebGL 上下文按这几项先建好再交给 Pixi（makePixiContext），只支持 WebGL，不是就放掉画布并抛错。
 */
export const createPixiStageApp = async (
    label: string,
    options: PixiStageOptions,
    resolveResolution: PixiSceneResolutionResolver,
    context: PixiStageContextOptions = {},
) => {
    const pixi = await loadPixi();
    const viewport = { width: hostWidth(options.host), height: hostHeight(options.host) };
    const contextOptions: ContextOptions = {
        // 画布透明：folia 的共享背景层要透出来，样式的底色由运行时自己的底层去压。
        backgroundAlpha: 0,
        antialias: options.antialias,
        powerPreference: 'high-performance',
        ...context,
    };
    const made = await makePixiContext(pixi, contextOptions, options.signal);
    const app = new pixi.Application();
    try {
        await app.init({
            width: viewport.width,
            height: viewport.height,
            ...contextOptions,
            ...made,
            autoDensity: true,
            resolution: resolveResolution(window.devicePixelRatio, options.renderScale, viewport),
            autoStart: false,
            sharedTicker: false,
            preference: 'webgl',
        });
    } catch (err) {
        // 上下文是上面先建好再交给 Pixi 的：Pixi 没接住就没人替它放，要等 GC 才还。显式丢掉，显卡那边的资源当场还回去。
        made.context?.getExtension('WEBGL_lose_context')?.loseContext();
        throw err;
    }
    const webgl: number = pixi.RendererType.WEBGL;
    if (app.renderer.type !== webgl) {
        app.destroy({ removeView: true });
        throw new Error(`${label} requires WebGL`);
    }
    return { pixi, app };
};

/**
 * 段落场景运行时的宿主骨架：样式把图层挂到 app.stage 上之后调 ready()，画布才放上页面。
 * 场景缓存按段落下标存（当前段 ±1），换歌走 PixiSongSwap 的两帧交接。
 * 样式之间不同的地方都是这里带缺省实现的钩子或抽象成员（每帧画什么、场景怎么建），骨架里不按样式分支。
 */
export abstract class PixiSceneRuntime<
    TOptions extends PixiStageOptions & {
        tuning: unknown;
        currentTime: MotionValue<number>;
        staticMode: boolean;
        song: PixiSceneSong<{ paragraphs: readonly unknown[] }>;
    },
    TEntry extends { index: number; holder: Container },
> {
    protected readonly sceneCache = new PixiSceneCache<TEntry>({
        count: () => this.options.song.program.paragraphs.length,
        build: index => {
            const entry = this.buildEntry(this.options.song, index);
            this.sceneLayer.addChild(entry.holder);
            return entry;
        },
        destroy: entry => this.destroyEntry(entry),
        detach: entry => entry.holder.parent?.removeChild(entry.holder),
    });
    /** 两帧换歌交接的状态机：样式每帧开头 advance，换下的场景之后一帧销毁一个，免得交接那一帧卡住。 */
    protected readonly songSwap = new PixiSongSwap<TOptions['song'], TEntry>({
        stage: song => this.stageSong(song),
        commit: (song, staged) => this.commitSong(song, staged),
        discard: entry => this.destroyEntry(entry),
    });
    protected activeIndex = -1;
    protected destroyed = false;
    private resizeObserver: ResizeObserver | null = null;
    protected width = 0;
    protected height = 0;
    protected renderResolution = 1;
    private rebuildTimer: ReturnType<typeof setTimeout> | null = null;
    /** 到期的一次重建；renderFrame 开头看到就把缓存场景清掉。 */
    protected rebuildDue = false;
    /** 段落场景的容器。 */
    protected sceneLayer!: Container;
    /** 片尾卡：换歌时作废手里的那一张（交接时连场景一起备好的在参数里，有就换成它），歌曲信息变了由样式自己重画。 */
    protected abstract credits: { invalidate(staged?: TEntry | null): void };

    protected constructor(
        protected readonly pixi: PixiModule,
        protected readonly options: TOptions,
        protected readonly app: Application,
        private readonly label: string,
    ) { }

    /** 实际的渲染倍率：样式的像素密度（或视口大小）乘上用户选的分辨率倍数。 */
    protected abstract resolveResolution(devicePixelRatio: number, scale: LyricRenderScale, viewport: PixiSceneViewport): number;

    /** 按当前歌建一个段落场景（还没挂到场景层上）。 */
    protected abstract buildEntry(song: TOptions['song'], index: number): TEntry;

    protected abstract destroyEntry(entry: TEntry): void;

    /** 时刻 time 所在的段落序号：交接时新歌从这一段建起。 */
    protected abstract findParagraphIndex(song: TOptions['song'], time: number): number;

    /** 渲染器跟上新尺寸或倍数之后：不进场景、按尺寸现画的东西在这里重画。 */
    protected abstract onResized(): void;

    /** 画框：主题或尺寸变了就重画；样式自己决定画不画。 */
    protected abstract drawOverlay(): void;

    /** 缓存之外运行时自己持有的图层与纹理；调用时缓存的场景已销毁，这里最后释放。 */
    protected abstract releaseLayers(): void;

    protected abstract renderFrame: () => void;

    /** 图层都挂好之后：先读完样式要用的东西，再分几步画出第一帧，画布才放上页面；中途取消或出错就销毁并抛出。 */
    protected async ready(): Promise<this> {
        try {
            if (this.interrupted()) throw this.cancelled();
            await this.loadAssets();
            await this.install();
            if (this.interrupted()) throw this.cancelled();
        } catch (err) {
            // 装到一半的运行时没有人接手：不管是不再要它（AbortError）还是第一帧自己出的错，都由这里收干净再抛出去。
            this.destroy();
            throw err;
        }
        return this;
    }

    /** 第一帧之前要先读好的东西（样式的图标、图片纹理）：在这里等。默认没有。 */
    protected async loadAssets(): Promise<void> { }

    /** 取消这一回创建：宿主认得 AbortError，不当作运行时建不出来。 */
    private cancelled() {
        return new DOMException(`${this.label} runtime creation was cancelled`, 'AbortError');
    }

    /**
     * 第一帧分几步做，步与步之间页面照常跑：建上下文后另起一个任务建第一个场景，它的着色器程序在页面照常跑时
     * 链接（linkPixiPrograms），之后画布才放上页面、画出来。中途取消就提前返回。
     * 等待期间运行时已经被销毁（不等信号就直接 destroy 的调用方）同样停手：再往下就会把销毁过的画布放回页面。
     */
    private async install() {
        await new Promise((resolve) => { window.setTimeout(resolve); });
        if (this.interrupted()) return;
        this.resizeToHost(true);
        this.renderFrame();
        await linkPixiPrograms(this.pixi, this.app.renderer, this.app.stage, this.label, this.options.signal);
        if (this.interrupted()) return;
        this.options.host.appendChild(this.app.canvas);
        this.app.canvas.style.cssText = 'width:100%;height:100%;display:block';
        this.app.ticker.add(this.renderFrame);
        this.resizeObserver = new ResizeObserver(() => {
            if (this.destroyed || !this.resizeToHost(false)) return;
            if (this.options.paused) this.renderOnce();
        });
        this.resizeObserver.observe(this.options.host);
        this.app.renderer.render(this.app.stage);
        if (!this.options.paused) this.app.start();
    }

    /** 等待期间运行时可能已经被销毁，或者这一回创建已经被取消。 */
    private interrupted() {
        return this.destroyed || this.options.signal?.aborted === true;
    }

    /** 尺寸没变返回 false。渲染器立刻跟上，不进场景的东西在 onResized 里重画；场景怎么跟上见 afterResized。 */
    protected resizeToHost(immediate: boolean) {
        if (this.destroyed) return false;
        const width = hostWidth(this.options.host);
        const height = hostHeight(this.options.host);
        const resolution = this.resolveResolution(window.devicePixelRatio, this.options.renderScale, { width, height });
        if (width === this.width && height === this.height && resolution === this.renderResolution) return false;
        this.width = width;
        this.height = height;
        this.renderResolution = resolution;
        this.app.renderer.resize(width, height, resolution);
        this.onResized();
        if (immediate) this.rebuildDue = true;
        else this.afterResized();
        return true;
    }

    /**
     * 宿主尺寸变了之后场景怎么跟上。缺省等一小会儿再重建（拖窗口时不每帧重建），旧的先留着；
     * 旧布局留着就是错的样式在 onResized 里已经把场景清掉了，覆写成什么都不做。
     */
    protected afterResized() {
        this.scheduleRebuild();
    }

    protected scheduleRebuild() {
        if (this.rebuildTimer !== null) clearTimeout(this.rebuildTimer);
        this.rebuildTimer = setTimeout(() => {
            this.rebuildTimer = null;
            if (this.destroyed) return;
            this.rebuildDue = true;
            if (this.options.paused) this.renderOnce();
        }, REBUILD_DEBOUNCE_MS);
    }

    protected clearScenes() {
        this.sceneCache.clear();
        this.activeIndex = -1;
    }

    /**
     * 换歌：新歌当前段落的场景在第一帧建好（旧歌还在画），第二帧切过去；换下的场景之后一帧销毁一个。
     * 重建运行时要重新初始化 WebGL、重新解码样式的纹理、重新排每一行，而且画布不在页面上，
     * 整个异步建的过程里画面是空的；所以只换场景层。
     * 不是真正的换歌（同一个 seed：主题改了、歌词晚到）、暂停中、还没有画面时直接替换。
     */
    swapSong(next: TOptions['song'], signal?: AbortSignal): Promise<void> {
        if (this.destroyed) return Promise.resolve();
        if (
            next.seed === this.options.song.seed
            || this.songSwap.active
            || this.width === 0
            || this.sceneCache.size === 0
            || this.options.paused
            || signal?.aborted
        ) {
            this.commitSong(next, null);
            if (this.options.paused) this.renderOnce();
            return Promise.resolve();
        }
        return this.songSwap.begin(next, signal);
    }

    /** 交接的第一帧：离屏建好新歌当前段落的场景（不进缓存，旧歌的场景被换下时它不受影响）。 */
    private stageSong(song: TOptions['song']) {
        const index = this.findParagraphIndex(song, this.options.currentTime.get());
        if (index < 0 || index >= song.program.paragraphs.length) return null;
        return this.stageEntry(song, index);
    }

    /** 建好交接用的那一个场景：藏起来挂在场景层上。要连同别的东西一起备好的样式（凝彩的片尾卡）在这里备。 */
    protected stageEntry(song: TOptions['song'], index: number): TEntry {
        const entry = this.buildEntry(song, index);
        entry.holder.visible = false;
        this.sceneLayer.addChild(entry.holder);
        return entry;
    }

    /**
     * 切到新歌。交接备好的场景直接收进缓存、换下的之后一帧销毁一个（PixiSceneCache.retireAll），
     * 没有备好的就把旧场景全清掉、下一帧现建。
     */
    protected commitSong(next: TOptions['song'], staged: TEntry | null) {
        const themeChanged = next.theme !== this.options.song.theme;
        this.options.song = next;
        if (staged) {
            this.sceneCache.retireAll();
            // 备好的场景是藏着挂上去的：收进缓存的这一刻亮出来。每帧自己定可见性的样式（花火、绘光）当帧就按它的规则覆盖回去。
            staged.holder.visible = true;
            this.sceneCache.adopt(staged.index, staged);
            this.activeIndex = staged.index;
        } else {
            this.clearScenes();
        }
        this.credits.invalidate(staged);
        if (themeChanged) this.drawOverlay();
    }

    renderOnce() {
        if (this.destroyed || !this.app.canvas.isConnected) return;
        this.renderFrame();
        this.present();
    }

    /** renderFrame 是样式自己的代码：它要是中途把运行时销毁了（画布已经收走），这一帧就不再画。 */
    private present() {
        if (this.destroyed) return;
        this.app.renderer.render(this.app.stage);
    }

    /** 就地换分辨率倍数：同窗口缩放，渲染器立刻跟上，场景（字形图集、粒子纹理、光栅化的字）防抖重建。 */
    setRenderScale(scale: LyricRenderScale) {
        if (this.destroyed || scale === this.options.renderScale) return;
        this.options.renderScale = scale;
        // 还没装好（第一帧前）时 install 里的 resizeToHost 会按新倍数来。
        if (this.width === 0) return;
        if (this.resizeToHost(false) && this.options.paused) this.renderOnce();
    }

    setStaticMode(staticMode: boolean) {
        if (this.destroyed || staticMode === this.options.staticMode) return;
        this.options.staticMode = staticMode;
        if (this.options.paused) this.renderOnce();
    }

    setPaused(paused: boolean) {
        if (this.destroyed) return;
        this.options.paused = paused;
        if (paused) {
            this.app.stop();
            this.renderOnce();
        } else {
            this.app.start();
        }
    }

    destroy() {
        if (this.destroyed) return;
        this.destroyed = true;
        // 先放掉等交接的人，否则 pixiRuntimeHost 的 drain 循环会一直停在这个 promise 上。
        this.songSwap.settle(false);
        if (this.rebuildTimer !== null) clearTimeout(this.rebuildTimer);
        this.rebuildTimer = null;
        this.resizeObserver?.disconnect();
        this.resizeObserver = null;
        this.app.stop();
        this.app.ticker.remove(this.renderFrame);
        this.sceneCache.destroyAll();
        this.releaseLayers();
        this.app.destroy({ removeView: true }, { children: true });
    }
}
