import { useMemo } from 'react';
import type { ThemeMode, DualTheme } from '../../../types';
import type { useStagePlaybackController } from '../playback/useStagePlaybackController';
import { FALLBACK_AI_DUAL_THEME } from '../../../services/themeSanitizer';
import { BASE_DUAL_THEME } from '../../../services/baseThemes';

// The two parts of the developer overlay's snapshot that take deriving: the now-playing stage's debug block, and the dual theme actually in effect.
type StageController = ReturnType<typeof useStagePlaybackController>;

export const useDevDebugSnapshotParts = ({
    stageSource, nowPlayingConnectionStatus, isNowPlayingStageActive, nowPlayingPaused,
    nowPlayingProgressMs, nowPlayingProgressQuality, nowPlayingTrack, nowPlayingLyricPayload, nowPlayingDebugInfo,
    bgMode, customTheme, aiTheme,
}: {
    stageSource: StageController['stageSource'];
    nowPlayingConnectionStatus: StageController['nowPlayingConnectionStatus'];
    isNowPlayingStageActive: StageController['isNowPlayingStageActive'];
    nowPlayingPaused: StageController['nowPlayingPaused'];
    nowPlayingProgressMs: StageController['nowPlayingProgressMs'];
    nowPlayingProgressQuality: StageController['nowPlayingProgressQuality'];
    nowPlayingTrack: StageController['nowPlayingTrack'];
    nowPlayingLyricPayload: StageController['nowPlayingLyricPayload'];
    nowPlayingDebugInfo: StageController['nowPlayingDebugInfo'];
    bgMode: ThemeMode;
    customTheme: DualTheme | null;
    aiTheme: DualTheme | null;
}) => {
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
