// Copyright (c) 2026 chthollyphile
import type { MotionValue } from 'framer-motion';
import type { Filter } from 'pixi.js';
import type { AudioBands, LumiereTuning, LyricRenderScale, Theme } from '../../../types';
import { createPixiStageApp, PixiSceneRuntime } from '../pixi/pixiSceneRuntime';
import { createLumiereAudioSampler, type LumiereAudioSampler } from './lumiereAudio';
import { findLumiereParagraphIndexAtTime, type LumiereProgram } from './lumiereProgram';
import {
    resolveLumiereBloomLevelDrop,
    resolveLumiereGraphicsResolution,
    resolveLumiereScaledRenderResolution,
    requiresLumiereSceneRebuild,
    toLumiereSceneTuning,
} from './lumiereRuntimeTuning';
import { resolveLumiereSceneFrames } from './lumiereSceneFrames';
import {
    applyLumiereLayerFrame,
    applyLumiereSceneQuality,
    buildLumiereSceneEntry,
    destroyLumiereSceneEntry,
    type LumiereSceneEntry,
    type LumiereSceneQuality,
} from './lumiereSceneEntry';
import { LumiereCreditsLayer } from './lumiereCreditsLayer';
import { LumiereDarkFieldLayer } from './lumiereDarkField';
import { buildLumiereOverlay } from './overlay';
import { createLightSprites, type LightSprites } from './light/sprites';
import type { LumiereSceneTuning } from './types';

// src/components/visualizer/lumiere/createLumierePixiRuntime.ts
// 绘光的 Pixi 运行时：建一次，换歌就地交接（pixiSceneRuntime.ts）。每帧只读 currentTime 这个 MotionValue，
// 按 lumiereSceneFrames 决定画哪几个段落场景，场景缓存当前段 ±1（同 tempera），一帧最多做一件贵的事
// （建一个场景 / 建片尾卡 / 销毁一个被换下的场景）。帧率跟随全局限帧（Pixi ticker 走被 frameRateLimiter
// 接管的 requestAnimationFrame）。只支持 WebGL：光场、bloom 都是 GLSL。
// 分辨率与抗锯齿（#929）：外壳把合出来的倍数与抗锯齿传进来；倍数就地改（同窗口缩放：渲染器立刻跟上，场景防抖重建），
// 抗锯齿只能建上下文时定，变了由外壳重建运行时。
type PixiModule = typeof import('pixi.js');

export interface LumiereSongMetadata {
    title?: string | null;
    artist?: string | null;
    album?: string | null;
}

/** 一首歌的全部输入；identity 变了就交给 swapSong。 */
export interface LumiereSongContext {
    /** 曲目身份；只有它变了才是真正的换歌，其余字段变（主题、歌词晚到）直接替换。 */
    seed: string | number | undefined;
    program: LumiereProgram;
    theme: Theme;
}

export interface LumiereRuntimeOptions {
    host: HTMLDivElement;
    song: LumiereSongContext;
    tuning: LumiereTuning;
    currentTime: MotionValue<number>;
    audioPower: MotionValue<number>;
    audioBands: AudioBands;
    staticMode: boolean;
    showText: boolean;
    paused: boolean;
    metadata: LumiereSongMetadata;
    /** 分辨率倍数（乘在 resolveLumiereRenderResolution 上，画质档再从乘过的分辨率降图形组）；预览传 1。 */
    renderScale: LyricRenderScale;
    /** MSAA：建上下文时定，原来写死关着。 */
    antialias: boolean;
    signal?: AbortSignal;
}

export class LumierePixiRuntime extends PixiSceneRuntime<LumiereRuntimeOptions, LumiereSceneEntry> {
    private readonly quality: LumiereSceneQuality = {
        bloom: 1, textBloom: 1, graphicsResolution: null, bloomLevelDrop: 0, passthrough: null,
    };
    /** 所有场景共用、就地修改的场景 tuning：每帧现读的字段改了立刻生效（见 LUMIERE_LIVE_SCENE_KEYS）。 */
    private readonly sceneTuning: LumiereSceneTuning;
    private readonly audio: LumiereAudioSampler;
    private readonly audioAt = () => this.audio.frame;

    /** 暗场底：在所有场景与片尾卡之下，不随段落转场变（见 lumiereDarkField.ts）。 */
    private darkField!: LumiereDarkFieldLayer;
    private overlayLayer!: import('pixi.js').Container;
    protected credits!: LumiereCreditsLayer;
    private sprites!: LightSprites;
    private passthrough!: Filter;

    private constructor(
        pixi: PixiModule,
        options: LumiereRuntimeOptions,
        app: import('pixi.js').Application,
        label: string,
    ) {
        super(pixi, options, app, label);
        this.sceneTuning = toLumiereSceneTuning(options.tuning, { showText: options.showText });
        this.audio = createLumiereAudioSampler({ audioPower: options.audioPower, audioBands: options.audioBands });
    }

    static async create(options: LumiereRuntimeOptions) {
        // 大头（图形组）画进 filter 纹理，MSAA 管不到；只剩画框细线，不值得整屏多重采样的解析开销。
        // 所以默认关；用户在「抗锯齿」里选了开才开。
        // 画布透明：folia 的共享背景层要透出来，由运行时的暗场层按暗场强度压暗。
        const { pixi, app } = await createPixiStageApp('Lumiere', options, resolveLumiereScaledRenderResolution);
        const runtime = new LumierePixiRuntime(pixi, options, app, 'Lumiere');
        runtime.sprites = createLightSprites(pixi);
        // 抗锯齿跟随画布（样式的抗锯齿设置；Pixi 的默认是 off）。
        runtime.passthrough = new pixi.AlphaFilter({ alpha: 1, antialias: 'inherit' });
        runtime.quality.passthrough = runtime.passthrough;
        runtime.darkField = new LumiereDarkFieldLayer(pixi);
        runtime.sceneLayer = new pixi.Container();
        // 交叉渐变时两个段落场景叠放，按段落顺序排。
        runtime.sceneLayer.sortableChildren = true;
        runtime.overlayLayer = new pixi.Container();
        runtime.credits = new LumiereCreditsLayer(pixi, runtime.sprites);
        app.stage.addChild(runtime.darkField.view, runtime.sceneLayer, runtime.credits.holder, runtime.overlayLayer);
        return runtime.ready();
    }

    protected override resolveResolution(devicePixelRatio: number, scale: LyricRenderScale) {
        return resolveLumiereScaledRenderResolution(devicePixelRatio, scale);
    }

    /** 画质档 + 视口 → 图形组分辨率与 bloom 减级，写到所有现存场景与片尾卡上。 */
    private refreshQuality() {
        const graphicsResolution = resolveLumiereGraphicsResolution(
            this.width, this.height, this.renderResolution, this.options.tuning.renderQuality,
        );
        this.quality.bloom = this.sceneTuning.bloom;
        this.quality.textBloom = this.sceneTuning.textBloom;
        this.quality.graphicsResolution = graphicsResolution < this.renderResolution ? graphicsResolution : null;
        this.quality.bloomLevelDrop = resolveLumiereBloomLevelDrop(this.renderResolution, graphicsResolution);
        this.sceneCache.forEach(entry => applyLumiereSceneQuality(entry.unit.scene, this.quality));
        if (this.songSwap.staged) applyLumiereSceneQuality(this.songSwap.staged.unit.scene, this.quality);
        this.credits.applyQuality(this.quality);
    }

    protected override drawOverlay() {
        // 画框是自建 context 的 Graphics，带 context: true 才会连 GPU 批数据一起放掉（见 lineArt 的 destroy）。
        this.overlayLayer.removeChildren().forEach(child => child.destroy({ children: true, context: true }));
        // 仅显示歌词文字时画框也是装饰，不画。
        if (!this.options.tuning.overlayFrame || this.options.tuning.textOnly || this.width === 0) return;
        this.overlayLayer.addChild(buildLumiereOverlay(this.pixi, {
            width: this.width,
            height: this.height,
            theme: this.options.song.theme,
            themeColorMix: this.options.tuning.themeColorMix,
        }));
    }

    protected override onResized() {
        this.refreshQuality();
        this.drawOverlay();
    }

    protected override buildEntry(song: LumiereSongContext, index: number) {
        return buildLumiereSceneEntry(this.pixi, {
            width: this.width,
            height: this.height,
            resolution: this.renderResolution,
            program: song.program,
            theme: song.theme,
            tuning: this.sceneTuning,
            sprites: this.sprites,
            audioAt: this.audioAt,
            showText: this.options.showText,
            quality: this.quality,
        }, index);
    }

    protected override destroyEntry(entry: LumiereSceneEntry) {
        destroyLumiereSceneEntry(entry, this.passthrough);
    }

    protected override findParagraphIndex(song: LumiereSongContext, time: number) {
        return findLumiereParagraphIndexAtTime(song.program, time);
    }

    protected override renderFrame = () => {
        if (this.destroyed) return;
        const time = this.options.currentTime.get();
        this.audio.sample(performance.now(), this.options.paused);
        this.songSwap.advance();
        if (this.rebuildDue) {
            this.rebuildDue = false;
            this.songSwap.dropStaged();
            this.clearScenes();
            this.credits.invalidate();
        }
        const { program, theme } = this.options.song;
        // 暗场强度每帧从共享 tuning 现读：拖滑块不重建场景；场景还没建好的第一帧也已经铺上。
        this.darkField.update(theme, this.sceneTuning.darkField, this.width, this.height);
        const frames = resolveLumiereSceneFrames(program, time, !this.options.staticMode);
        let builtThisFrame = false;
        if (frames.activeIndex !== this.activeIndex) {
            this.activeIndex = frames.activeIndex;
            this.sceneCache.prune(frames.activeIndex, new Set(frames.layers.map(layer => layer.index)));
        }
        frames.layers.forEach(layer => {
            if (!this.sceneCache.has(layer.index)) {
                this.sceneCache.ensure(layer.index);
                builtThisFrame = true;
            }
        });

        const creditsFrame = this.credits.resolveFrame(time, program, this.options.metadata);
        if (!builtThisFrame && !this.songSwap.active) {
            // 一帧只做一件贵的事，按优先级：释放换下的场景 → 预建下一段 → 片尾卡 → 预建上一段。
            const next = frames.activeIndex + 1;
            const previous = frames.activeIndex - 1;
            if (this.sceneCache.hasRetired) {
                this.sceneCache.drainRetired();
            } else if (next < program.paragraphs.length && !this.sceneCache.has(next)) {
                this.sceneCache.ensure(next);
            } else if (this.credits.needsBuild(time, program, this.options.metadata)) {
                this.credits.build(this.creditBuildContext(theme));
            } else if (previous >= 0 && !this.sceneCache.has(previous)) {
                this.sceneCache.ensure(previous);
            }
        }
        if (creditsFrame.active && !this.credits.built && this.credits.hasMetadata(this.options.metadata)) {
            this.credits.build(this.creditBuildContext(theme));
        }

        const lyricAlpha = creditsFrame.active ? creditsFrame.lyricAlpha : 1;
        const lyricBlur = creditsFrame.active ? creditsFrame.lyricBlur : 0;
        const blurResolution = this.renderResolution * 0.5;
        this.sceneCache.forEach((entry, index) => {
            // 同时在画的段落最多两三个，直接找，不必每帧建一张表。
            const layer = frames.layers.find(candidate => candidate.index === index);
            const alpha = (layer?.alpha ?? 0) * lyricAlpha;
            entry.holder.visible = alpha > 0.002;
            if (!entry.holder.visible || !layer) return;
            entry.unit.update(time);
            applyLumiereLayerFrame(this.pixi, entry, {
                alpha,
                scale: layer.scale,
                blur: Math.max(layer.blur, lyricBlur),
            }, blurResolution);
        });
        this.credits.update(time, creditsFrame, this.width, this.height);
    };

    private creditBuildContext(theme: Theme) {
        return {
            width: this.width,
            height: this.height,
            resolution: this.renderResolution,
            theme,
            metadata: this.options.metadata,
            tuning: this.sceneTuning,
            quality: this.quality,
        };
    }

    /** 就地应用 tuning：每帧现读的字段直接改，bloom 强度写进 filter，烘焙进场景的字段防抖重建。 */
    setTuning(tuning: LumiereTuning) {
        if (this.destroyed || tuning === this.options.tuning) return;
        const previousTuning = this.options.tuning;
        this.options.tuning = tuning;
        this.applySceneTuning();
        if (
            previousTuning.overlayFrame !== tuning.overlayFrame
            || previousTuning.textOnly !== tuning.textOnly
            || previousTuning.themeColorMix !== tuning.themeColorMix
        ) this.drawOverlay();
        if (this.options.paused) this.renderOnce();
    }

    setShowText(showText: boolean) {
        if (this.destroyed || showText === this.options.showText) return;
        this.options.showText = showText;
        this.sceneCache.forEach(entry => {
            entry.unit.scene.text.visible = showText;
        });
        if (this.songSwap.staged) this.songSwap.staged.unit.scene.text.visible = showText;
        this.applySceneTuning();
        if (this.options.paused) this.renderOnce();
    }

    private applySceneTuning() {
        const previous = { ...this.sceneTuning };
        const next = toLumiereSceneTuning(this.options.tuning, { showText: this.options.showText });
        Object.assign(this.sceneTuning, next);
        this.refreshQuality();
        if (requiresLumiereSceneRebuild(previous, next)) this.scheduleRebuild();
    }

    setAudioSources(audioPower: MotionValue<number>, audioBands: AudioBands) {
        this.audio.setSources({ audioPower, audioBands });
    }

    setSongMetadata(metadata: LumiereSongMetadata) {
        if (this.destroyed) return;
        const current = this.options.metadata;
        if (current.title === metadata.title && current.artist === metadata.artist && current.album === metadata.album) return;
        this.options.metadata = { ...metadata };
        this.credits.invalidate();
        if (this.options.paused) this.renderOnce();
    }

    protected override releaseLayers() {
        this.credits?.destroy();
        this.darkField?.destroy();
        this.overlayLayer?.removeChildren().forEach(child => child.destroy({ children: true, context: true }));
        // 光点纹理与直通 filter 由运行时持有，场景与片尾卡都已销毁，这里最后释放。
        this.sprites?.destroy();
        this.passthrough?.destroy();
    }
}
