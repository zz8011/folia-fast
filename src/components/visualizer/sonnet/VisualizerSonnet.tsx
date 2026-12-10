import { useCallback, useRef } from 'react';
import type React from 'react';
import { DEFAULT_SONNET_TUNING } from '../../../types';
import type { Line, SonnetTuning } from '../../../types';
import type { VisualizerSharedProps } from '../definition';
import { usePixiSceneShell } from '../pixi/usePixiSceneShell';
import { useFoliumTunings } from '@/mods/folium/registries/tunings';
import { useVisualizerSettingsStore } from '../../../stores/useVisualizerSettingsStore';
import { smartBeatActive } from '../../../services/beatFx/beatEffects';
import type {
    SonnetPixiRuntime,
    SonnetSongContext,
} from './createSonnetPixiRuntime';
import { compileSonnetProgram } from './sonnetProgram';
import type { SonnetProgram } from './types';

// src/components/visualizer/sonnet/VisualizerSonnet.tsx
// Mounts the lazily loaded Pixi director while React retains shell and subtitle responsibilities.
// 外壳本身（字幕层、兜底文字、换歌、暂停）在 pixi/usePixiSceneShell 里；这里只剩商籁自己的输入：
// 模组调参、智能节拍开关、编译，和哪些设置变了要重建运行时。
const EMPTY_SONNET_LINES: Line[] = [];

/** 纯音乐 / 歌词还没到：整首都是 ♪ 虚拟行，构图照常换。 */
const INSTRUMENTAL_SONNET_LINES: Line[] = Array.from({ length: 60 }, (_, index) => ({
    id: `virtual-staff-${index}`,
    startTime: index * 8,
    endTime: index * 8 + 6,
    fullText: '♪',
    words: [],
    isChorus: false,
}));

/** 商籁沿用自己原来那两组字幕字号（跟着歌词字号缩放）；各模式共用的那一组是给别的样式的，换过去字号就变了。 */
const resolveSonnetSubtitleFontSizes = (lyricsFontScale: number) => ({
    translationFontSize: `clamp(${1.05 * lyricsFontScale}rem, ${2.2 * lyricsFontScale}vw, ${1.25 * lyricsFontScale}rem)`,
    upcomingFontSize: `clamp(${0.9 * lyricsFontScale}rem, ${1.8 * lyricsFontScale}vw, ${1.05 * lyricsFontScale}rem)`,
});

const VisualizerSonnet: React.FC<VisualizerSharedProps> = (props) => {
    const {
        showText = true,
        lyricsFontScale = 1,
        staticMode = false,
        background,
        sonnetTuning = DEFAULT_SONNET_TUNING,
    } = props;
    const transparentBackground = background?.transparent ?? false;
    // Mod-driven per-frame multipliers (K3Panel etc.). Read once per render; the
    // runtime hot-swaps them via setModulation so the Pixi context is never rebuilt.
    // Keys are the Folium tunables declared in ./entry.tsx.
    const modulation = useFoliumTunings('sonnet');
    // 智能动感模式 is one setting for every visualizer, so it is not part of the Sonnet tuning prop.
    const smartBeatEnabled = useVisualizerSettingsStore(state => smartBeatActive(state.smartBeat));
    const smartBeatEnabledRef = useRef(smartBeatEnabled);
    smartBeatEnabledRef.current = smartBeatEnabled;

    // 关了文字不画 ♪：纯音乐的虚拟行同样编成空程序。
    const compile = useCallback(
        (lines: Line[], songSeed: string | number | undefined) => compileSonnetProgram(
            showText ? lines : EMPTY_SONNET_LINES,
            songSeed,
        ),
        [showText],
    );
    const compileInstrumental = useCallback(
        (songSeed: string | number | undefined) => compile(INSTRUMENTAL_SONNET_LINES, songSeed),
        [compile],
    );
    // 样式自己的实时输入：运行时建好之后按最新值推一次，之后哪个变了再推（两个都是重建场景或只换一张表，不重建上下文）。
    const push = useCallback((runtime: SonnetPixiRuntime) => {
        runtime.setSmartBeatEnabled(smartBeatEnabled);
        runtime.setModulation(modulation);
    }, [smartBeatEnabled, modulation]);

    // 分辨率与抗锯齿（#929）：全局挡位叠上本样式的覆盖。倍数乘在 textureResolution 上；抗锯齿「自动」是原来的
    // !postProcessEnabled（开了后处理画面画进滤镜自己的多重采样目标，画布 MSAA 只剩画框边缘受益）。
    // 预览（样式架小图、样式窗口、主题乐园）保持原来的密度和抗锯齿，不跟这两个设置。
    return usePixiSceneShell<SonnetPixiRuntime, SonnetProgram, SonnetTuning, SonnetSongContext>({
        props,
        defaultSeed: 'sonnet',
        tuning: sonnetTuning,
        label: 'Sonnet',
        compile,
        compileInstrumental,
        // Only inputs that genuinely need a new WebGL context. The song is handed to the live
        // runtime instead - see SonnetPixiRuntime.swapSong.
        // Of the tuning, only what shapes the canvas or the icon textures (whether the canvas is
        // antialiased - post-processing decides that unless the 抗锯齿 setting forces it); the rest
        // goes through setTuning, which rebuilds the scenes on the live context. The 分辨率 multiplier
        // is pushed in place through setRenderScale.
        rebuildKey: ({ antialiasMode }) => [
            lyricsFontScale,
            sonnetTuning.textureResolution,
            // 场景上的滤镜按设置本身（自动 / 开 / 关）决定要不要多重采样，画布的开关分不出「自动」。
            antialiasMode,
            sonnetTuning.showOnlyText,
            sonnetTuning.showBackgroundDecor,
            staticMode,
            transparentBackground,
        ],
        antialiasWhenAuto: tuning => !tuning.postProcessEnabled,
        isBlank: program => program.paragraphs.length === 0,
        subtitleFontSizes: resolveSonnetSubtitleFontSizes,
        push,
        create: async (song, { host, signal, antialias, antialiasMode, currentTime, latest }) => {
            const { SonnetPixiRuntime } = await import('./createSonnetPixiRuntime');
            const live = latest();
            return SonnetPixiRuntime.create({
                host,
                song,
                tuning: live.tuning,
                renderScale: live.renderScale,
                antialias,
                antialiasMode,
                smartBeatEnabled: smartBeatEnabledRef.current,
                currentTime,
                audioPower: props.audioPower,
                audioBands: props.audioBands,
                lyricsFontScale,
                staticMode,
                transparentBackground,
                paused: live.paused,
                songTitle: live.metadata.title,
                songArtist: live.metadata.artist,
                songAlbum: live.metadata.album,
                signal,
                modulation,
            });
        },
        swap: (runtime, song, signal) => runtime.swapSong(song, signal),
        fallbackFontWeight: 600,
    });
};

export default VisualizerSonnet;
