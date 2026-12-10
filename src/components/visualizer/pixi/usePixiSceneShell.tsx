// Copyright (c) 2026 chthollyphile
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { MotionValue } from 'framer-motion';
import type { AudioBands, Line, LyricRenderOverride, LyricRenderScale } from '../../../types';
import { resolveThemeFontStack, resolveThemeFontWeight } from '../../../utils/fontStacks';
import { resolveLyricAntialias } from '../../../utils/lyricRenderQuality';
import { getLineRenderEndTime } from '../../../utils/lyrics/renderHints';
import type { VisualizerSharedProps } from '../definition';
import { useLyricRenderQuality } from '../renderQuality/useLyricRenderQuality';
import { useVisualizerRuntime } from '../runtime';
import { useVisualizerSongCommit } from '../songHandover';
import { resolveSubtitleFontSizes } from '../subtitleFontSizes';
import VisualizerShell from '../VisualizerShell';
import VisualizerSubtitleOverlay from '../VisualizerSubtitleOverlay';
import type { PixiSceneMetadata, PixiSceneSong } from './pixiSceneRuntime';
import { useVisualizerPixiHost } from './pixiRuntimeHost';

// src/components/visualizer/pixi/usePixiSceneShell.tsx
// 段落场景类样式的 React 外壳（花火、绘光）：挂共享 shell / 字幕层，把按需加载的 Pixi 运行时建一次，
// 换歌、tuning、暂停都就地推给它。每帧的时间只在运行时的 draw loop 里读 currentTime，不进 React state。
const EMPTY_LINES: Line[] = [];
/** useVisualizerRuntime 的 activeLine 在类型上不为空，currentLineIndex 越界（还没唱到第一句）时拿到的却是 null。 */
const fullTextOf = (line: Line | null) => line?.fullText;

/** 外壳就地推给运行时的那几个方法；段落场景运行时都有。 */
export interface PixiSceneRuntimeSurface<TTuning> {
    setTuning(tuning: TTuning): void;
    setRenderScale(scale: LyricRenderScale): void;
    setShowText(showText: boolean): void;
    setStaticMode(staticMode: boolean): void;
    setSongMetadata(metadata: PixiSceneMetadata): void;
    setPaused(paused: boolean): void;
    renderOnce(): void;
    destroy(): void;
    /** 按音频取样的运行时才实现（绘光）。 */
    setAudioSources?(audioPower: MotionValue<number>, audioBands: AudioBands): void;
}

/** 建运行时那一刻的输入。 */
export interface PixiSceneInputs<TTuning> {
    host: HTMLDivElement;
    signal: AbortSignal;
    antialias: boolean;
    currentTime: MotionValue<number>;
    /** 建运行时期间这些输入可能已经变了：用到时才取，拿到的是最新的。 */
    latest: () => {
        tuning: TTuning;
        paused: boolean;
        showText: boolean;
        staticMode: boolean;
        renderScale: LyricRenderScale;
        audioPower: MotionValue<number>;
        audioBands: AudioBands;
        metadata: PixiSceneMetadata;
    };
}

export interface PixiSceneShellOptions<
    TRuntime extends PixiSceneRuntimeSurface<TTuning>,
    TProgram,
    TTuning extends { render?: LyricRenderOverride | null },
> {
    props: VisualizerSharedProps;
    /** 没传 seed 时用的缺省值（各样式自己的名字）。 */
    defaultSeed: string;
    /** 样式的 tuning（props 里按样式命名的那一项）。 */
    tuning: TTuning;
    /** 控制台输出用的名字，如 `Hanabi`。 */
    label: string;
    /** 把已提交的歌词编译成样式的程序；这个函数的身份变了就重新编译。 */
    compile: (lines: Line[], seed: string | number | undefined) => TProgram;
    /** 建运行时（连同它自己的按需加载）；图标之类要先加载好的东西在这里等。 */
    create: (song: PixiSceneSong<TProgram>, inputs: PixiSceneInputs<TTuning>) => Promise<TRuntime>;
    /** 换歌：先把这首歌要的东西加载好，再交给运行时就地交接。 */
    swap: (runtime: TRuntime, song: PixiSceneSong<TProgram>, signal: AbortSignal) => Promise<void> | void;
    /** 运行时建不出来时文字兜底用多粗的字。 */
    fallbackFontWeight: number;
}

export const usePixiSceneShell = <TRuntime extends PixiSceneRuntimeSurface<TTuning>, TProgram, TTuning extends { render?: LyricRenderOverride | null }>({
    props,
    defaultSeed,
    tuning,
    label,
    compile,
    create,
    swap,
    fallbackFontWeight,
}: PixiSceneShellOptions<TRuntime, TProgram, TTuning>) => {
    const {
        currentTime,
        currentLineIndex,
        lines,
        theme,
        audioPower,
        audioBands,
        showText = true,
        lyricsFontScale = 1,
        staticMode = false,
        paused = false,
        seed = defaultSeed,
        songTitle,
        songArtist,
        songAlbum,
        isPlayerChromeHidden = false,
        hideTranslationSubtitle = false,
        subtitleOverlayLayout,
        subtitleTheme,
        subtitleFontScale,
        subtitleOverlayOpacity,
        subtitleOverlayBackground,
        subtitleUpcomingLyricsBlur,
        isPreviewMode = false,
    } = props;
    const { t } = useTranslation();
    const hostRef = useRef<HTMLDivElement>(null);
    const [runtimeFailed, setRuntimeFailed] = useState(false);

    // 分辨率与抗锯齿（#929）：全局挡位叠上本样式的覆盖。预览（样式架小图、主题乐园）保持原来的密度、不开 MSAA。
    // 抗锯齿原来写死关着，「自动」就是关。
    const renderQuality = useLyricRenderQuality(tuning.render);
    const renderScale = isPreviewMode ? 1 : renderQuality.scale;
    const antialias = isPreviewMode ? false : resolveLyricAntialias(renderQuality.antialias, false);

    // 运行时创建期间这些输入可能已经变了；create 完成后按最新值补一次。
    const latestRef = useRef({ tuning, paused, showText, staticMode, renderScale, audioPower, audioBands, metadata: { title: songTitle, artist: songArtist, album: songAlbum } });
    latestRef.current = {
        tuning,
        paused,
        showText,
        staticMode,
        renderScale,
        audioPower,
        audioBands,
        metadata: { title: songTitle, artist: songArtist, album: songAlbum },
    };

    // 真正在画的歌：切歌时滞后于 props，免得对着还没到的歌词重建场景（songHandover.ts）。
    const committedSong = useVisualizerSongCommit({
        seed,
        lines,
        currentTime,
        readyGraceMs: 3000,
    });
    const committedSeed = committedSong.seed;
    const committedLines = committedSong.isInstrumental ? EMPTY_LINES : committedSong.lines;

    const program = useMemo(() => compile(committedLines, committedSeed), [committedLines, committedSeed, compile]);
    const { activeLine, recentCompletedLine, nextLines } = useVisualizerRuntime({
        currentTime,
        currentLineIndex,
        lines,
        getLineEndTime: getLineRenderEndTime,
    });

    const songContext = useMemo<PixiSceneSong<TProgram>>(
        () => ({ seed: committedSeed, program, theme }),
        [committedSeed, program, theme],
    );

    const runtimeRef = useVisualizerPixiHost<TRuntime, PixiSceneSong<TProgram>>({
        hostRef,
        label,
        // 只有真正需要新 WebGL 上下文的输入（抗锯齿只能建上下文时定）；歌、tuning、分辨率、暂停、静态模式都就地推给运行时。
        rebuildKey: [currentTime, antialias],
        song: songContext,
        create: async (host, song, signal) => {
            const runtime = await create(song, { host, signal, antialias, currentTime, latest: () => latestRef.current });
            const current = latestRef.current;
            runtime.setSongMetadata(current.metadata);
            runtime.setTuning(current.tuning);
            runtime.setRenderScale(current.renderScale);
            runtime.setShowText(current.showText);
            runtime.setStaticMode(current.staticMode);
            runtime.setAudioSources?.(current.audioPower, current.audioBands);
            runtime.setPaused(current.paused);
            return runtime;
        },
        swap,
        destroy: runtime => runtime.destroy(),
        onFailedChange: setRuntimeFailed,
    });

    useEffect(() => {
        runtimeRef.current?.setTuning(tuning);
    }, [tuning, runtimeRef]);

    useEffect(() => {
        runtimeRef.current?.setRenderScale(renderScale);
    }, [renderScale, runtimeRef]);

    useEffect(() => {
        runtimeRef.current?.setShowText(showText);
    }, [showText, runtimeRef]);

    useEffect(() => {
        runtimeRef.current?.setStaticMode(staticMode);
    }, [staticMode, runtimeRef]);

    // 音频源换了就换上；按音频取样的运行时才理它。
    useEffect(() => {
        runtimeRef.current?.setAudioSources?.(audioPower, audioBands);
    }, [audioPower, audioBands, runtimeRef]);

    useEffect(() => {
        runtimeRef.current?.setSongMetadata(latestRef.current.metadata);
    }, [songAlbum, songArtist, songTitle, runtimeRef]);

    useEffect(() => {
        runtimeRef.current?.setPaused(paused);
    }, [paused, runtimeRef]);

    // 暂停时 ticker 停着，拖动进度要手动补一帧。
    useEffect(() => currentTime.on('change', () => {
        if (paused) runtimeRef.current?.renderOnce();
    }), [currentTime, paused, runtimeRef]);

    const fallbackFontFamily = resolveThemeFontStack(theme);
    const fallbackWeight = resolveThemeFontWeight(theme, fallbackFontWeight);
    const subtitleFontSizes = resolveSubtitleFontSizes(lyricsFontScale);
    const finalLine = lines.at(-1);
    // 片尾卡出来以后不再在字幕里重复最后一句。
    const creditsRecentCompletedLine = recentCompletedLine === finalLine ? null : recentCompletedLine;

    return (
        <VisualizerShell
            theme={theme}
            audioPower={audioPower}
            audioBands={audioBands}
            sharedProps={props}
        >
            <div className="pointer-events-none absolute inset-0 z-10 overflow-hidden">
                <div ref={hostRef} className="absolute inset-0 z-10" aria-hidden="true" />
                {runtimeFailed && (
                    <div
                        className="absolute inset-0 flex items-center justify-center px-10 text-center transition-opacity duration-300"
                        style={{
                            color: theme.primaryColor,
                            fontFamily: fallbackFontFamily,
                            fontWeight: fallbackWeight,
                            fontSize: `clamp(2rem, ${5.4 * lyricsFontScale}vw, 5.6rem)`,
                        }}
                    >
                        {showText && !committedSong.isInstrumental ? (fullTextOf(activeLine) || t('ui.waitingForMusic')) : null}
                    </div>
                )}
            </div>

            <VisualizerSubtitleOverlay
                showText={showText}
                activeLine={activeLine}
                recentCompletedLine={creditsRecentCompletedLine}
                nextLines={nextLines}
                theme={theme}
                subtitleTheme={subtitleTheme}
                translationFontSize={subtitleFontSizes.translationFontSize}
                upcomingFontSize={subtitleFontSizes.upcomingFontSize}
                subtitleFontScale={subtitleFontScale}
                subtitleOverlayOpacity={subtitleOverlayOpacity}
                subtitleOverlayBackground={subtitleOverlayBackground}
                subtitleUpcomingLyricsBlur={subtitleUpcomingLyricsBlur}
                isPlayerChromeHidden={isPlayerChromeHidden}
                hideTranslationSubtitle={hideTranslationSubtitle}
                subtitleOverlayLayout={subtitleOverlayLayout}
            />
        </VisualizerShell>
    );
};
