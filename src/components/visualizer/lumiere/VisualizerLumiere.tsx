// Copyright (c) 2026 chthollyphile
import { useCallback } from 'react';
import type React from 'react';
import { DEFAULT_LUMIERE_TUNING } from '../../../types';
import type { Line, LumiereTuning } from '../../../types';
import { loadLucideIcons } from '../../../services/lucideIconResolver';
import type { VisualizerSharedProps } from '../definition';
import { usePixiSceneShell } from '../pixi/usePixiSceneShell';
import type { LumierePixiRuntime } from './createLumierePixiRuntime';
import { compileLumiereProgram, type LumiereProgram } from './lumiereProgram';
import { resolveLumiereCompileOptions } from './lumiereRuntimeTuning';

// src/components/visualizer/lumiere/VisualizerLumiere.tsx
// 绘光的 React 外壳：挂共享 shell / 字幕层，把按需加载的 Pixi 运行时建一次，换歌、tuning、暂停都就地推给它。
// 每帧的时间只在运行时的 draw loop 里读 currentTime，不进 React state。

const VisualizerLumiere: React.FC<VisualizerSharedProps> = (props) => {
    const { lumiereTuning = DEFAULT_LUMIERE_TUNING } = props;
    // 纯音乐 / 歌词还没到：编译成只有间奏镜头的程序（folia 不给 visualizer 传歌曲时长，用编译器的缺省时长），
    // 光照照常，不造 ♪ 虚拟行。showText 关掉时仍按真实歌词编译，镜头节奏跟着歌走，只是不画字。
    // 轨迹过渡改变编译结果：切换时重新编译，新程序走同曲替换（swapSong → commitSong 清场景缓存），不重建 WebGL。
    // 画质档（renderQuality）照旧在 tuning 里，从乘过倍数的渲染分辨率往下降图形组。
    const seamlessTransitions = lumiereTuning.seamlessTransitions;
    const compile = useCallback(
        (lines: Line[], seed: string | number | undefined) => compileLumiereProgram(lines, seed, {}, resolveLumiereCompileOptions({ seamlessTransitions })),
        [seamlessTransitions],
    );
    return usePixiSceneShell<LumierePixiRuntime, LumiereProgram, LumiereTuning>({
        props,
        defaultSeed: 'lumiere',
        tuning: lumiereTuning,
        label: 'Lumiere',
        compile,
        // 场景同步建，主题图标线稿只画已加载的图标：建运行时和换歌前先把这首歌的主题图标加载好。
        create: async (song, { host, signal, antialias, currentTime, latest }) => {
            const [{ LumierePixiRuntime }] = await Promise.all([
                import('./createLumierePixiRuntime'),
                loadLucideIcons(song.theme.lyricsIcons),
            ]);
            const live = latest();
            return LumierePixiRuntime.create({
                host,
                song,
                tuning: live.tuning,
                currentTime,
                audioPower: live.audioPower,
                audioBands: live.audioBands,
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
            await loadLucideIcons(song.theme.lyricsIcons);
            return runtime.swapSong(song, signal);
        },
        fallbackFontWeight: 500,
    });
};

export default VisualizerLumiere;
