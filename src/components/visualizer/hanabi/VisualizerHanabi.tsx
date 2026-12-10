// Copyright (c) 2026 chthollyphile
import type React from 'react';
import type { Theme } from '../../../types';
import { loadLucideIcons } from '../../../services/lucideIconResolver';
import type { VisualizerSharedProps } from '../definition';
import { usePixiSceneShell } from '../pixi/usePixiSceneShell';
import type { HanabiPixiRuntime } from './createHanabiPixiRuntime';
import { compileHanabiProgram, type HanabiProgram } from './hanabiProgram';
import { HANABI_FALLBACK_ICON } from './collage/collagePlan';
import type { HanabiTuning } from './types';

// src/components/visualizer/hanabi/VisualizerHanabi.tsx
// 花火的 React 外壳：挂共享 shell / 字幕层，把按需加载的 Pixi 运行时建一次，换歌、tuning、暂停都就地推给它。
// 每帧的时间只在运行时的 draw loop 里读 currentTime，不进 React state。

/** 场景同步建，拼贴里的图标贴纸只画已加载的图标：建运行时与换歌 / 换主题前先把主题图标和花加载好。 */
const loadHanabiIcons = (theme: Theme) => loadLucideIcons([...(theme.lyricsIcons ?? []), HANABI_FALLBACK_ICON]);

const VisualizerHanabi: React.FC<VisualizerSharedProps & { hanabiTuning: HanabiTuning }> = (props) => {
    // 纯音乐 / 歌词还没到：编译成只有间奏镜头的程序（烟花照常一路升空）。showText 关掉时仍按真实歌词编译，
    // 镜头节奏跟着歌走，只是不画字。
    return usePixiSceneShell<HanabiPixiRuntime, HanabiProgram, HanabiTuning>({
        props,
        defaultSeed: 'hanabi',
        tuning: props.hanabiTuning,
        label: 'Hanabi',
        compile: compileHanabiProgram,
        create: async (song, { host, signal, antialias, currentTime, latest }) => {
            const [{ HanabiPixiRuntime }] = await Promise.all([
                import('./createHanabiPixiRuntime'),
                loadHanabiIcons(song.theme),
            ]);
            const live = latest();
            return HanabiPixiRuntime.create({
                host,
                song,
                tuning: live.tuning,
                currentTime,
                staticMode: live.staticMode,
                showText: live.showText,
                paused: live.paused,
                metadata: live.metadata,
                renderScale: live.renderScale,
                antialias,
                signal,
            });
        },
        swap: async (runtime, song, signal) => {
            await loadHanabiIcons(song.theme);
            return runtime.swapSong(song, signal);
        },
        fallbackFontWeight: 700,
    });
};

export default VisualizerHanabi;
