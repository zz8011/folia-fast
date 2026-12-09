import { useMemo } from 'react';
import { FALLBACK_AI_DUAL_THEME } from '../../../services/themeSanitizer';
import { BASE_DUAL_THEME } from '../../../services/baseThemes';
import type { useThemeController } from '../../../hooks/useThemeController';
import type { useStagePlaybackController } from '../playback/useStagePlaybackController';
import type { buildDebugSnapshot } from './buildDebugSnapshot';

// src/components/app/presentation/useDevDebugSnapshotInputs.ts — 开发者调试浮层读的两份派生值：舞台「正在播放」的那一段，和此刻生效的那套双色主题。

type ThemeController = ReturnType<typeof useThemeController>;
type StageController = ReturnType<typeof useStagePlaybackController>;
type SnapshotArgs = Parameters<typeof buildDebugSnapshot>[0];

export interface DevDebugSnapshotInputsDeps {
    stageSource: StageController['stageSource'];
    nowPlayingConnectionStatus: StageController['nowPlayingConnectionStatus'];
    isNowPlayingStageActive: boolean;
    nowPlayingPaused: StageController['nowPlayingPaused'];
    nowPlayingProgressMs: StageController['nowPlayingProgressMs'];
    nowPlayingProgressQuality: StageController['nowPlayingProgressQuality'];
    nowPlayingTrack: StageController['nowPlayingTrack'];
    nowPlayingLyricPayload: StageController['nowPlayingLyricPayload'];
    nowPlayingDebugInfo: StageController['nowPlayingDebugInfo'];
    bgMode: ThemeController['bgMode'];
    customTheme: ThemeController['customTheme'];
    aiTheme: ThemeController['aiTheme'];
}

export interface DevDebugSnapshotInputs {
    nowPlayingDebugSnapshot: SnapshotArgs['nowPlayingDebug'];
    activeDualTheme: SnapshotArgs['activeDualTheme'];
}

export const useDevDebugSnapshotInputs = (deps: DevDebugSnapshotInputsDeps): DevDebugSnapshotInputs => {
    const {
        stageSource, nowPlayingConnectionStatus, isNowPlayingStageActive, nowPlayingPaused, nowPlayingProgressMs,
        nowPlayingProgressQuality, nowPlayingTrack, nowPlayingLyricPayload, nowPlayingDebugInfo,
        bgMode, customTheme, aiTheme,
    } = deps;
    const nowPlayingDebugSnapshot = useMemo(() => (
        stageSource === 'now-playing'
            ? {
                connectionStatus: nowPlayingConnectionStatus,
                isActive: isNowPlayingStageActive,
                paused: nowPlayingPaused,
                progressMs: nowPlayingProgressMs,
                progressQuality: nowPlayingProgressQuality,
                trackTitle: nowPlayingTrack?.title ?? nowPlayingLyricPayload?.title ?? null,
                durationSec: (nowPlayingTrack?.durationMs ?? nowPlayingLyricPayload?.durationMs ?? 0) / 1000,
                ...nowPlayingDebugInfo,
            }
            : null
    ), [
        isNowPlayingStageActive,
        nowPlayingConnectionStatus,
        nowPlayingDebugInfo,
        nowPlayingLyricPayload?.durationMs,
        nowPlayingLyricPayload?.title,
        nowPlayingPaused,
        nowPlayingProgressMs,
        nowPlayingProgressQuality,
        nowPlayingTrack?.durationMs,
        nowPlayingTrack?.title,
        stageSource,
    ]);
    const activeDualTheme = useMemo(() => {
        if (bgMode === 'custom' && customTheme) {
            return customTheme;
        }
        if (bgMode === 'ai') {
            return aiTheme ?? FALLBACK_AI_DUAL_THEME;
        }
        return BASE_DUAL_THEME;
    }, [bgMode, customTheme, aiTheme]);
    return { nowPlayingDebugSnapshot, activeDualTheme };
};
