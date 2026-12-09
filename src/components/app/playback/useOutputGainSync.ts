import { useCallback } from 'react';
import { clampMediaVolume } from '../../../utils/appPlaybackHelpers';
import type { usePlaybackRuntimeRefs } from './usePlaybackRuntimeRefs';

// src/components/app/playback/useOutputGainSync.ts — 把目标音量写到输出：有 gain 节点时走 WebAudio（可带平滑），否则直接写到音频元素上。

type RuntimeRefs = ReturnType<typeof usePlaybackRuntimeRefs>;

export interface OutputGainSyncDeps {
    audioRef: RuntimeRefs['audioRef'];
    audioContextRef: RuntimeRefs['audioContextRef'];
    gainNodeRef: RuntimeRefs['gainNodeRef'];
    isMuted: boolean;
}

export const useOutputGainSync = ({
    audioRef, audioContextRef, gainNodeRef, isMuted,
}: OutputGainSyncDeps) => useCallback((targetVolume: number, smoothing = 0.015) => {
    const clampedVolume = clampMediaVolume(targetVolume);

    if (gainNodeRef.current && audioContextRef.current) {
        // Volume only. ReplayGain lives on each deck now, because during a blend the two
        // tracks need their own compensation and this node is shared by both.
        if (smoothing <= 0) {
            gainNodeRef.current.gain.setValueAtTime(
                clampedVolume,
                audioContextRef.current.currentTime
            );
        } else {
            gainNodeRef.current.gain.setTargetAtTime(
                clampedVolume,
                audioContextRef.current.currentTime,
                smoothing
            );
        }

        if (audioRef.current) {
            audioRef.current.volume = 1;
            audioRef.current.muted = false;
        }
        return;
    }

    if (audioRef.current) {
        audioRef.current.volume = clampedVolume;
        audioRef.current.muted = isMuted;
    }
}, [audioRef, audioContextRef, gainNodeRef, isMuted]);
