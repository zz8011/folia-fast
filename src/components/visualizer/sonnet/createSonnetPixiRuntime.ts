import type { MotionValue } from 'framer-motion';
import type { Application, Container, Graphics, Texture } from 'pixi.js';
import type { AudioBands, LyricAntialias, LyricRenderScale, SonnetTuning, Theme } from '../../../types';
import { resolveLyricPixelRatio } from '../../../utils/lyricRenderQuality';
import type { SonnetProgram } from './types';
import { findSonnetParagraphIndexAtTime } from './sonnetProgram';
import { buildSonnetScene, type SceneView } from './sonnetSceneBuilder';
import { snapResolutionToTexturePool } from '../pixi/pixiTextureBudget';
import {
    destroySonnetContainerChildren,
    destroySonnetDisplayTree,
    unloadSonnetDisplayTree,
} from './sonnetPixiResources';
import {
    buildSonnetCreditsPoster,
    hasSonnetCreditsMetadata,
    resolveSonnetCreditsFrame,
} from './sonnetCredits';
import {
    createPixiStageApp,
    type PixiModule,
    type PixiSceneMetadata,
    type PixiSceneViewport,
    PixiSceneRuntime,
    type PixiStageOptions,
} from '../pixi/pixiSceneRuntime';
import { sonnetDebugState } from './sonnetDebug';
import { createSonnetBeatFxReader } from './sonnetBeatFx';
import { readSonnetModulation, type SonnetShotFrameContext, updateSonnetShot } from './sonnetShotFrame';
import { findSonnetActiveShotIndex, resolveSonnetSceneTransitionFrame } from './sonnetSceneFrame';
import { drawSonnetFrameOverlay } from './sonnetFrameOverlay';
import { SonnetOutroBlur } from './sonnetOutroBlur';
import {
    loadSonnetIconTextures,
    releaseSonnetIconUrls,
    type SonnetIconTextures,
} from './sonnetIconTextures';

// src/components/visualizer/sonnet/createSonnetPixiRuntime.ts
// Owns Pixi lifecycle and mutates bounded scene views directly from absolute playback time.
// shot 逐帧姿态、场景转场选择、画框、片尾模糊与主题图标纹理在相邻模块；这里只管生命周期、
// 段落场景缓存、换歌溶解和每帧调度；建上下文、第一帧、尺寸跟随、暂停这些宿主控制流在
// pixi/pixiSceneRuntime.ts 的公共骨架里。

/**
 * Everything about the runtime that belongs to one track. Swapped in place rather than rebuilt -
 * see `swapSong`.
 */
export interface SonnetSongContext {
    /**
     * Track identity. Only a change here is a real song change; the rest of this object also
     * moves when the theme is edited or lyrics are hidden, and those must swap silently rather
     * than play a dissolve.
     */
    seed: string | number | undefined;
    program: SonnetProgram;
    theme: Theme;
}

/** Length of the full dissolve: cover in, swap, cover out. */
export const SONNET_SONG_SWAP_MS = 560;

/**
 * How far into the dissolve the incoming scene is built. Late enough that the cover is already
 * most of the way opaque, early enough to leave headroom before the swap at the halfway point.
 */
const SONNET_SWAP_STAGE_PROGRESS = 0.35;

export interface SonnetRuntimeOptions extends PixiStageOptions {
    /** Everything about the song on screen; swapped in place rather than rebuilt - see `swapSong`. */
    song: SonnetSongContext;
    tuning: SonnetTuning;
    /**
     * 抗锯齿设置本身（全局挡位叠上样式覆盖；预览里是 'auto'）：场景上的滤镜按它决定要不要多重采样
     * （resolveSonnetSceneFilterAntialias）。和 antialias 一样只在创建时定，变了由外壳重建。
     */
    antialiasMode: LyricAntialias;
    /** 智能动感模式 (`smartBeatActive`: on or cached); its strengths reach the frame through the beat clock. */
    smartBeatEnabled: boolean;
    currentTime: MotionValue<number>;
    audioPower?: MotionValue<number>;
    audioBands?: AudioBands;
    lyricsFontScale: number;
    staticMode: boolean;
    transparentBackground: boolean;
    songTitle?: string | null;
    songArtist?: string | null;
    songAlbum?: string | null;
    /** Mod-driven per-frame multipliers (e.g. `{ cameraScale: 1.4 }`). Defaults to 1 = no change. */
    modulation?: Record<string, number>;
}

/**
 * 渲染器实际用的 resolution：样式的像素密度（`textureResolution`）乘上用户选的分辨率倍数，再吸附到纹理池档位。
 * 吸附随视口变，所以 resize 和倍数变化时都要重算。
 */
const resolveSonnetRenderResolution = (
    width: number,
    height: number,
    tuning: SonnetTuning,
    renderScale: LyricRenderScale,
) => snapResolutionToTexturePool(width, height, resolveLyricPixelRatio(tuning.textureResolution, renderScale));

/** 两份 tuning 除了 render 一项之外全都一样（其余字段都是原始值）。 */
const onlyRenderChanged = (previous: SonnetTuning, next: SonnetTuning) => (
    (Object.keys(next) as Array<keyof SonnetTuning>).every(key => key === 'render' || previous[key] === next[key])
);

/** A paragraph scene as the cache and the handover hold it. */
interface SonnetSceneEntry {
    index: number;
    holder: Container;
    scene: SceneView;
}

/**
 * 商籁的运行时。宿主控制流在骨架里；换歌不走骨架的两帧交接：那一个两帧就切过去，这里是一整段
 * 遮盖溶解、按墙钟推进（见 swapSong），所以 swapSong 连同它的交接状态整个由商籁自己管。
 */
export class SonnetPixiRuntime extends PixiSceneRuntime<SonnetRuntimeOptions, SonnetSceneEntry> {
    private readonly iconTextures = new Map<string, Texture>();
    private readonly iconUrls = new Set<string>();
    /** 智能动感模式 frame reader; yields null unless it is on and the track's beats are installed. */
    private readonly readBeatFx = createSonnetBeatFxReader();
    /**
     * An in-flight song handover. Driven by the wall clock, unlike every other transition here:
     * those derive their progress from absolute playback time so a seek stays stable, but that
     * clock belongs to the outgoing track and says nothing about when this swap started.
     */
    private dissolve: {
        /** Cleared once committed; the rest of the dissolve is the uncover. */
        pending: SonnetSongContext | null;
        /** Already acquired for the incoming theme; adopted on commit, released if abandoned. */
        pendingIcons: SonnetIconTextures | null;
        /** The incoming scene, built under the cover before the commit needs it. */
        staged: SonnetSceneEntry | null;
        startedAt: number;
        settle: () => void;
        /** Drops the abort listener, so a long skip session cannot pile them up on one signal. */
        detachAbort: () => void;
    } | null = null;
    private swapCover: Graphics | null = null;

    private sceneContainer!: Container;
    private creditsContainer!: Container;
    private overlayContainer!: Container;
    private outroBlur!: SonnetOutroBlur;

    /** The poster is never cached here: invalidating it draws it again against the song now on screen. */
    protected readonly credits = { invalidate: () => this.drawCredits() };

    private constructor(
        pixi: PixiModule,
        options: SonnetRuntimeOptions,
        app: Application,
    ) {
        super(pixi, options, app, 'Sonnet');
    }

    static async create(options: SonnetRuntimeOptions) {
        // With post-processing the scene is drawn into the filter's own multisampled target and
        // the canvas only gets the filtered picture and the frame marks: its 4-sample buffers
        // would cost about 190 MB of video memory for those. The marks' edges are then not
        // smoothed. That is the default; the 抗锯齿 setting can force it either way, and
        // the resolved value is part of the host's rebuild key, so a change applies.
        const { pixi, app } = await createPixiStageApp('Sonnet', options, (_devicePixelRatio, scale, viewport) => (
            resolveSonnetRenderResolution(viewport.width, viewport.height, options.tuning, scale)
        ));
        const runtime = new SonnetPixiRuntime(pixi, options, app);
        runtime.sceneContainer = new pixi.Container();
        runtime.creditsContainer = new pixi.Container();
        runtime.overlayContainer = new pixi.Container();
        runtime.outroBlur = new SonnetOutroBlur(pixi);
        runtime.sceneLayer = runtime.sceneContainer;
        app.stage.addChild(runtime.sceneContainer, runtime.creditsContainer, runtime.overlayContainer);
        return runtime.ready();
    }

    protected override resolveResolution(
        _devicePixelRatio: number,
        scale: LyricRenderScale,
        viewport: PixiSceneViewport,
    ): number {
        return resolveSonnetRenderResolution(viewport.width, viewport.height, this.options.tuning, scale);
    }

    /** The theme's icons are decoded once and shared by every scene; the handover decodes the incoming theme's separately. */
    protected override async loadAssets() {
        const loaded = await this.loadIconTextures(this.options.song.theme);
        loaded.textures.forEach((texture, key) => this.iconTextures.set(key, texture));
        loaded.urls.forEach(url => this.iconUrls.add(url));
    }

    protected override onResized() {
        // The texture-pool snap depends on the viewport, so a resize can move the pooled filter
        // targets across a bucket boundary even though the setting never changed. The scenes'
        // filters are sized from the canvas resolution when a scene is built, and every scene is
        // rebuilt below.
        this.dropStagedScene();
        this.clearScenes();
        this.drawCredits();
        this.drawOverlay();
    }

    /** 旧布局留着就是错的：场景在上面已经清掉，不需要再等一拍重建。 */
    protected override afterResized() { }

    private drawCredits() {
        destroySonnetContainerChildren(this.creditsContainer);
        if (this.options.tuning.showOnlyText) return;
        const metadata = {
            title: this.options.songTitle,
            artist: this.options.songArtist,
            album: this.options.songAlbum,
        };
        if (!hasSonnetCreditsMetadata(metadata)) return;
        this.creditsContainer.addChild(buildSonnetCreditsPoster(
            this.pixi,
            this.options.song.theme,
            metadata,
            this.width,
            this.height,
            this.options.lyricsFontScale,
        ));
        this.creditsContainer.pivot.set(this.width / 2, this.height / 2);
        this.creditsContainer.position.set(this.width / 2, this.height / 2);
        this.creditsContainer.visible = false;
    }

    setSongMetadata(metadata: PixiSceneMetadata) {
        if (this.destroyed) return;
        const changed = this.options.songTitle !== metadata.title
            || this.options.songArtist !== metadata.artist
            || this.options.songAlbum !== metadata.album;
        if (!changed) return;

        this.options.songTitle = metadata.title;
        this.options.songArtist = metadata.artist;
        this.options.songAlbum = metadata.album;
        if (this.width > 0 && this.height > 0) {
            this.drawCredits();
            if (this.options.paused) this.renderOnce();
        }
    }

    protected override drawOverlay() {
        drawSonnetFrameOverlay(this.pixi, this.overlayContainer, this.width, this.height, this.options.tuning, this.options.song.theme);
    }

    private async loadIconTextures(theme: Theme): Promise<SonnetIconTextures> {
        return loadSonnetIconTextures(this.pixi, theme, this.options.tuning);
    }

    private releaseIconUrls(urls: Set<string>) {
        releaseSonnetIconUrls(this.pixi, urls);
    }

    /** 逐个场景销毁之外，片尾模糊挂着的滤镜也在这里摘掉。 */
    protected override clearScenes() {
        this.outroBlur.clear();
        super.clearScenes();
    }

    private destroyScene(scene: SceneView) {
        if (this.outroBlur.isOn(scene)) this.outroBlur.clear();
        this.sceneContainer.removeChild(scene.container);
        unloadSonnetDisplayTree(scene.container);
        scene.container.filters = null;
        scene.shots.forEach((shot) => {
            shot.haloLayer.filters = null;
        });
        scene.postProcessFilters.forEach(filter => filter.destroy());
        // 逐节点销毁：destroy({ children: true }) 会留下每个 Graphics 自建的 GraphicsContext 与它的 GPU 缓冲。
        destroySonnetDisplayTree(scene.container);
    }

    /**
     * Builds one paragraph scene. This is the expensive call in the whole runtime: it runs the
     * typography layout over every grapheme and then creates a `pixi.Text` per glyph. Nothing
     * here should ever run more than once per frame.
     */
    private buildScene(
        song: SonnetSongContext,
        iconTextures: Map<string, Texture>,
        index: number,
    ) {
        return buildSonnetScene(this.pixi, {
            programSeed: song.program.seed,
            host: this.options.host,
            theme: song.theme,
            tuning: this.options.tuning,
            smartBeatEnabled: this.options.smartBeatEnabled,
            lyricsFontScale: this.options.lyricsFontScale,
            staticMode: this.options.staticMode,
            transparentBackground: this.options.transparentBackground,
            renderResolution: this.app.renderer.resolution,
            antialiasMode: this.options.antialiasMode,
        }, iconTextures, song.program.paragraphs[index]);
    }

    protected override buildEntry(song: SonnetSongContext, index: number): SonnetSceneEntry {
        const scene = this.buildScene(song, this.iconTextures, index);
        return { index, holder: scene.container, scene };
    }

    protected override destroyEntry(entry: SonnetSceneEntry) {
        this.destroyScene(entry.scene);
    }

    protected override findParagraphIndex(song: SonnetSongContext, time: number) {
        return findSonnetParagraphIndexAtTime(song.program, time);
    }

    protected renderFrame = () => {
        if (this.destroyed) return;
        // Advanced before the paragraph lookup so a commit lands on this frame's scene selection
        // instead of leaving one frame of the outgoing program on the incoming one.
        this.advanceSongSwap();
        const program = this.options.song.program;
        if (program.paragraphs.length === 0) {
            sonnetDebugState.activeShot = null;
            sonnetDebugState.paragraphIndex = -1;
            return;
        }
        const time = this.options.currentTime.get();
        const paragraphIndex = findSonnetParagraphIndexAtTime(program, time);
        if (paragraphIndex !== this.activeIndex) {
            this.activeIndex = paragraphIndex;
            this.sceneCache.ensure(paragraphIndex);
            this.sceneCache.prune(paragraphIndex);
        } else if (!this.dissolve) {
            // Neighbours are pre-rolls for a boundary that is still ahead, so at most one is built
            // per frame rather than piling three onto the frame that just changed paragraph.
            // A scene build runs the layout over every grapheme and creates a pixi.Text per glyph;
            // three at once is a dropped frame.
            const next = paragraphIndex + 1;
            const previous = paragraphIndex - 1;
            if (next < program.paragraphs.length && !this.sceneCache.has(next)) {
                this.sceneCache.ensure(next);
            } else if (previous >= 0 && !this.sceneCache.has(previous)) {
                this.sceneCache.ensure(previous);
            }
        }
        // The size the renderer was last fitted to. Reading the host here instead would force a
        // synchronous layout every frame, and the ResizeObserver refits both together anyway.
        const width = this.width;
        const height = this.height;
        const finalParagraph = program.paragraphs.at(-1);
        const creditsFrame = resolveSonnetCreditsFrame(
            time,
            finalParagraph?.endTime ?? Number.POSITIVE_INFINITY,
        );
        const hasCredits = this.creditsContainer.children.length > 0;
        // Read once per frame, before any shot, so every consumer sees the same envelopes.
        const beatFx = this.options.staticMode ? null : this.readBeatFx(this.options.audioBands, this.options.smartBeatEnabled);
        const shotFrameContext: SonnetShotFrameContext = {
            tuning: this.options.tuning,
            smartBeatEnabled: this.options.smartBeatEnabled,
            theme: this.options.song.theme,
            audioBands: this.options.audioBands,
            audioPower: this.options.audioPower,
            mod: this.mod,
            beatFx,
        };

        this.sceneCache.forEach((entry, index) => {
            const scene = entry.scene;
            const isActive = index === paragraphIndex;

            // Strict visibility: only the active scene is ever drawn. Zero overlap between scenes.
            scene.container.visible = isActive;
            if (!isActive) {
                const previousShot = scene.shots[scene.activeShotIndex];
                if (previousShot) unloadSonnetDisplayTree(previousShot.container);
                scene.activeShotIndex = -1;
                return;
            }

            const transitionsEnabled = this.options.tuning.enableTransitions && !this.options.staticMode;
            const visibleShotIndex = findSonnetActiveShotIndex(scene, time);
            const transitionFrame = resolveSonnetSceneTransitionFrame(
                program,
                scene,
                index,
                visibleShotIndex,
                time,
                transitionsEnabled,
            );
            scene.shots.forEach((shot, shotIndex) => {
                const isShotActive = shotIndex === visibleShotIndex;
                shot.container.visible = isShotActive;
                if (!isShotActive) return;
                updateSonnetShot(shot, time, width, height, 0, shotFrameContext);
            });
            if (scene.activeShotIndex !== visibleShotIndex) {
                const previousShot = scene.shots[scene.activeShotIndex];
                if (previousShot) unloadSonnetDisplayTree(previousShot.container);
                scene.activeShotIndex = visibleShotIndex;
            }
            // Publish the active shot so the dev overlay's Sonnet tab can inspect it.
            sonnetDebugState.activeShot = scene.shots[visibleShotIndex]?.debugInfo ?? null;
            sonnetDebugState.paragraphIndex = index;

            const isFinalScene = index === program.paragraphs.length - 1;
            const lyricAlpha = isFinalScene && hasCredits ? creditsFrame.lyricAlpha : 1;
            const transitionMotionScale = this.mod('transitionMotionScale');
            const transitionBlurScale = this.mod('transitionBlurScale');
            const transitionGlitchScale = this.mod('transitionGlitchScale');
            scene.container.alpha = transitionFrame.alpha * lyricAlpha;
            scene.container.pivot.set(width / 2, height / 2);
            scene.container.position.set(
                width / 2 + transitionFrame.x * width * transitionMotionScale,
                height / 2 + transitionFrame.y * height * transitionMotionScale,
            );
            scene.container.scale.set(1 + (transitionFrame.scale - 1) * transitionMotionScale);
            scene.container.rotation = transitionFrame.rotation * transitionMotionScale;
            if (scene.transitionBlurFilter) {
                scene.transitionBlurFilter.strength = transitionFrame.blur * transitionBlurScale;
                scene.transitionBlurFilter.enabled = transitionFrame.blur > 0.01;
            }
            if (scene.transitionGlitchEffect) {
                const transitionGlitch = transitionFrame.glitch * transitionGlitchScale;
                // The downbeat tear shares this filter; the stronger of the two drives it.
                const beatTearWins = !!beatFx && beatFx.tear > transitionGlitch;
                const glitchAmount = beatTearWins ? beatFx!.tear : transitionGlitch;
                scene.transitionGlitchEffect.update(
                    glitchAmount,
                    beatTearWins ? beatFx!.tearSeed : transitionFrame.glitchSeed,
                );
                scene.transitionGlitchEffect.filter.enabled = beatTearWins
                    ? glitchAmount > 0.01
                    : transitionFrame.glitch > 0.01;
            }

            if (isFinalScene && hasCredits) {
                this.outroBlur.update(scene, creditsFrame.lyricBlur, this.app.renderer.resolution);
            }
        });

        if (!creditsFrame.active || !hasCredits) this.outroBlur.clear();
        this.creditsContainer.visible = creditsFrame.active && hasCredits && !this.options.tuning.showOnlyText;
        this.creditsContainer.alpha = creditsFrame.posterAlpha;
        this.creditsContainer.position.set(
            width / 2,
            height / 2 + creditsFrame.posterOffsetY * height,
        );
        this.creditsContainer.scale.set(creditsFrame.posterScale);
    };

    /**
     * Hands the renderer a new track without rebuilding it. A rebuild re-initialises WebGL and the
     * icon texture pool with the canvas out of the DOM, so the frame goes empty for the whole
     * async build. Here the incoming theme's icons are warmed while the outgoing song is still
     * rendering, and only the scene layer changes - under a cover, so the cut is never a hole.
     *
     * Resolves when the cover has faded back out.
     */
    override async swapSong(next: SonnetSongContext, signal?: AbortSignal): Promise<void> {
        if (this.destroyed) return;
        // Nothing is on screen to protect: no scene has been sized yet, or the outgoing program
        // had no paragraphs at all. Covering an empty frame would only add a flash. And a swap
        // that is not a track change gets no dissolve at all - see SonnetSongContext.seed.
        const isCoverWorthwhile = next.seed !== this.options.song.seed
            && !this.dissolve
            && this.width > 0
            && this.options.song.program.paragraphs.length > 0
            && !signal?.aborted;

        // Warmed before the cover starts, so the dissolve is never waiting on a decode.
        const pendingIcons = await this.loadIconTextures(next.theme);
        if (this.destroyed || signal?.aborted) {
            this.releaseIconUrls(pendingIcons.urls);
            return;
        }
        if (!isCoverWorthwhile) {
            this.commitSongContext(next, pendingIcons);
            return;
        }

        await new Promise<void>((resolve) => {
            const onAbort = () => this.settleSongSwap();
            this.dissolve = {
                pending: next,
                pendingIcons,
                staged: null,
                startedAt: performance.now(),
                settle: resolve,
                detachAbort: () => signal?.removeEventListener('abort', onAbort),
            };
            signal?.addEventListener('abort', onAbort, { once: true });
            // The ticker is stopped while paused, so the cover would freeze halfway. Run it for
            // the length of the dissolve and hand the pause back at the end.
            if (this.options.paused) this.app.start();
        });
    }

    /** The swap itself, at the instant the cover is opaque. */
    private commitSongContext(
        next: SonnetSongContext,
        icons: SonnetIconTextures,
        staged?: SonnetSceneEntry | null,
    ) {
        this.options.song = next;
        // Acquire-then-release: a url both themes want keeps a live refcount throughout.
        this.releaseIconUrls(this.iconUrls);
        this.iconTextures.clear();
        icons.textures.forEach((texture, key) => this.iconTextures.set(key, texture));
        icons.urls.forEach(url => this.iconUrls.add(url));
        // clearScenes only walks the cache, and a staged scene is deliberately not in it yet, so
        // it survives the teardown of the song it is replacing.
        this.clearScenes();
        if (staged) {
            staged.scene.container.visible = true;
            this.sceneCache.adopt(staged.index, staged);
            // Adopted as the active paragraph so the frame that commits builds nothing at all.
            this.activeIndex = staged.index;
        }
        if (this.width > 0 && this.height > 0) {
            this.credits.invalidate();
            this.drawOverlay();
        }
    }

    /** Finishes an in-flight handover immediately, committing whatever it was still holding. */
    private settleSongSwap() {
        const swap = this.dissolve;
        if (!swap) return;
        this.dissolve = null;
        swap.detachAbort();
        if (this.destroyed) {
            if (swap.pendingIcons) this.releaseIconUrls(swap.pendingIcons.urls);
            // Never adopted, so nothing else will ever free it.
            if (swap.staged) this.destroyScene(swap.staged.scene);
        } else {
            if (swap.pending && swap.pendingIcons) {
                this.commitSongContext(swap.pending, swap.pendingIcons, swap.staged);
            } else if (swap.staged) {
                this.destroyScene(swap.staged.scene);
            }
            if (this.options.paused) this.app.stop();
        }
        this.disposeSwapCover();
        swap.settle();
    }

    private disposeSwapCover() {
        if (!this.swapCover) return;
        this.app.stage.removeChild(this.swapCover);
        this.swapCover.destroy();
        this.swapCover = null;
    }

    /** Staged against the old viewport or the old options, so it can no longer be adopted. */
    private dropStagedScene() {
        const swap = this.dissolve;
        if (!swap?.staged) return;
        this.destroyScene(swap.staged.scene);
        swap.staged = null;
    }

    /**
     * Advances the wall-clock dissolve by one frame. The cover is a plain full-bleed rect added
     * above every container - not a filter - so it cannot interact with the per-scene blur and
     * glitch filters, and the frame is never transparent at any point of the swap.
     */
    private advanceSongSwap() {
        const swap = this.dissolve;
        if (!swap) return;
        const progress = (performance.now() - swap.startedAt) / SONNET_SONG_SWAP_MS;
        if (swap.pending && swap.pendingIcons && !swap.staged && progress >= SONNET_SWAP_STAGE_PROGRESS) {
            // Built here, not at the commit: this is one scene's worth of layout and glyph
            // rasterisation, and the frame it costs is spent with the cover most of the way in
            // rather than on the frame the listener is looking at the new song on.
            const index = this.findParagraphIndex(swap.pending, this.options.currentTime.get());
            if (index >= 0 && index < swap.pending.program.paragraphs.length) {
                const scene = this.buildScene(swap.pending, swap.pendingIcons.textures, index);
                scene.container.visible = false;
                this.sceneContainer.addChild(scene.container);
                swap.staged = { index, holder: scene.container, scene };
            }
        }
        if (swap.pending && swap.pendingIcons && progress >= 0.5) {
            this.commitSongContext(swap.pending, swap.pendingIcons, swap.staged);
            swap.pending = null;
            swap.pendingIcons = null;
            swap.staged = null;
        }
        if (progress >= 1) {
            this.settleSongSwap();
            return;
        }

        if (!this.swapCover) {
            this.swapCover = new this.pixi.Graphics();
            // Added last, so it sits above the scene, credits and overlay containers.
            this.app.stage.addChild(this.swapCover);
        }
        const cover = this.swapCover;
        // 0 -> 1 -> 0 across the dissolve, opaque exactly where the commit lands.
        cover.alpha = 1 - Math.abs(progress * 2 - 1);
        cover.clear();
        cover
            .rect(0, 0, this.width, this.height)
            .fill({ color: this.pixi.Color.shared.setValue(this.options.song.theme.backgroundColor).toNumber() });
    }

    /** Reads a mod modulation key, falling back to 1 so the frame is unchanged when absent. */
    private readonly mod = (key: string): number => readSonnetModulation(this.options.modulation, key);

    /**
     * Applies a settings change to the live runtime. Every scene is rebuilt against the new
     * tuning, but the WebGL context, the canvas and the icon textures stay; the settings that
     * shape those (`textureResolution`, `showOnlyText`, `showBackgroundDecor`, and the resolved
     * antialiasing, which follows `postProcessEnabled` by default) are part of the
     * host's rebuild key instead.
     */
    setTuning(tuning: SonnetTuning) {
        if (this.destroyed || this.options.tuning === tuning) return;
        const previous = this.options.tuning;
        this.options.tuning = tuning;
        // 只动了 render（分辨率 / 抗锯齿覆盖）时场景不用重建：外壳把合出来的倍数经 setRenderScale 推来，
        // 抗锯齿则在重建键里。
        if (onlyRenderChanged(previous, tuning)) return;
        this.rebuildScenes();
    }

    /**
     * 换分辨率倍数：就地改渲染器的 resolution，不重建 WebGL 上下文；场景按新 surface 重建一遍
     * （文字纹理跟着新密度）。首次 resize 之前只记下来，install 的那次 resize 会用上。
     *
     * 骨架按 renderResolution 判断尺寸和倍数变没变，所以它要和渲染器同步：只改渲染器的话，
     * 之后同尺寸的 resizeToHost 会把这次当成倍数又变了一回，白清一遍场景。
     */
    override setRenderScale(renderScale: LyricRenderScale) {
        if (this.destroyed || this.options.renderScale === renderScale) return;
        this.options.renderScale = renderScale;
        if (this.width <= 0 || this.height <= 0) return;
        const resolution = resolveSonnetRenderResolution(this.width, this.height, this.options.tuning, renderScale);
        if (resolution === this.app.renderer.resolution) return;
        this.renderResolution = resolution;
        this.app.renderer.resize(this.width, this.height, resolution);
        this.rebuildScenes();
    }

    /**
     * Switches 智能动感模式. Scenes are built with or without its MG onset pop and tear filter, so they
     * are rebuilt like a tuning change; the 轻拍 / 重拍 strengths never come here, the beat clock
     * applies them to the signals every frame.
     */
    setSmartBeatEnabled(enabled: boolean) {
        if (this.destroyed || this.options.smartBeatEnabled === enabled) return;
        this.options.smartBeatEnabled = enabled;
        this.rebuildScenes();
    }

    /**
     * 静态模式编在场景里（转场、智能动感都按它建），就地改不了：变了由外壳重建运行时（VisualizerSonnet 的 rebuildKey）。
     * 快换下的那个运行时不跟着改，免得它最后几帧按另一种模式画。
     */
    override setStaticMode() { }

    /** Rebuilds every scene against the current options on the live context. */
    private rebuildScenes() {
        this.dropStagedScene();
        this.clearScenes();
        // Before the first resize pass there is nothing sized to redraw; the install pass
        // draws both against real dimensions.
        if (this.width > 0 && this.height > 0) {
            this.drawCredits();
            this.drawOverlay();
        }
        if (this.options.paused) this.renderOnce();
    }

    /** Hot-swaps the modulation map every time a mod slider moves, without recreating the Pixi context. */
    setModulation(modulation: Record<string, number>) {
        // The shell pushes this next to the 智能动感开关 too; an unchanged map has nothing to redraw.
        if (this.destroyed || this.options.modulation === modulation) return;
        this.options.modulation = modulation;
        if (this.options.paused) this.renderOnce();
    }

    override destroy() {
        if (this.destroyed) return;
        sonnetDebugState.activeShot = null;
        sonnetDebugState.paragraphIndex = -1;
        super.destroy();
    }

    protected override releaseLayers() {
        // Release whoever is awaiting the handover before tearing the app down, otherwise that
        // promise never settles and the caller's drain loop stays parked on it.
        this.settleSongSwap();
        destroySonnetContainerChildren(this.creditsContainer);
        this.iconTextures.clear();
        this.releaseIconUrls(this.iconUrls);
    }
}
